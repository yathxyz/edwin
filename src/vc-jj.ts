/* jj's log (docs/steps.md, "The jj log and change view"): the status view of a jj workspace, as SPC g g shows it
   there and SPC g J anywhere in one, and the change view RET opens from it, the change's header, description and
   diff by file and hunk. Both are views of git's buffers (VcView, src/vc-git.ts): the same drawing, rows, folds,
   motions and visits, each with its own model.

   Everything is read through the runner (src/vc.ts), from an explicit template whose every field is a JSON value
   (json()), one change a line: no line of jj's graph text is ever parsed, and the user's log templates, graph
   style and date format do not change what is read. A row is issued for one commit at one repository operation.
   Reads ignore the working copy; a bookmark, tag or later version of the same change cannot redirect a row.

   The everyday operations (docs/steps.md, "jj new, describe, edit, abandon and squash") act on the change at point
   in the log, or the one the change view shows, by the issued commit and operation: o new, c describe, e edit, x abandon (after
   asking), s squash into the parent. o, c, e, x, s, r, S, u and C-r (redo) are Scheme commands (scm/worktree-jj.scm)
   over the write interface (src/vc-write.ts); this file registers their operation kinds. A description is written in the
   host's vc-message-mode buffer and given on standard input, or as one --message= argument; jj itself never opens
   an editor (JJ_EDITOR is false).

   The rewrites (docs/steps.md, "jj rebase, split by file, undo and redo"): r marks the change at point as the
   source and r on another rebases it and its descendants onto that one; S in the change view splits the files at
   point or selected off into a change of their own; u undoes jj's last operation after saying which, C-r redoes.

   Remotes and bookmarks (docs/steps.md, "jj git fetch and push, and bookmarks"): f f and f a fetch, p p pushes the
   bookmarks on the change at point, p c the change under a new bookmark, p d the deletions, in the background as
   git's remote commands run; b c, s, r, d, f, t and u create, set, rename, delete, forget, track and untrack a
   bookmark. All are Scheme commands over the write interface (scm/worktree-jj.scm). A name goes to jj as a string literal (quoted), as `exact:` where jj would take a pattern; the git jj
   starts for the transport runs with the runner's jjTransportEnv. */

(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E;
const { intern, signal } = L;
const cur = () => E.current;
const F = VcView.faces, shown = VcView.shown;

/* Each read: at most this much output, and this long. A diff past the bound shows no files. */
const MAX_BYTES = 16 * 1024 * 1024;
const READ = { timeout: 120000, maxBytes: MAX_BYTES, lossy: true };
/* jj log has no offset in its default topological ordering. A larger
   explicit page needs another prefix; cap both that query and the retained display. */
const PAGE = 256, MAX_CHANGES = 4096;

const COMMIT = /^[0-9a-f]{40,64}$/, CHANGE = /^[k-z]{32,64}$/;
const revOf = (commit: string) => `commit_id(${commit})`;
const atOp = (op: string) => `--at-operation=${op}`;
const snapshot = (op: string) => ['--ignore-working-copy', atOp(op)];

interface LogLine { commit: string; change: string; rev: string; text: string; spans: VcSpans; data: SchemeValue[] }
/* A change as the change view shows it. */
interface JjShow {
  change: string; commit: string;
  parents: string[]; parentChanges: string[];
  bookmarks: string; tags: string;
  author: string; authorDate: string; committer: string; committerDate: string;
  description: string;
  current: boolean; root: boolean; empty: boolean; conflict: boolean; immutable: boolean; divergent: boolean;
  files: VcDiffFile[]; note: string | null;
  conflicts?: Set<string>;
}
/* The log: its changes, how many it asks for, whether there are more. */
interface JjLog { op: string; lines: LogLine[]; limit: number; more: boolean }
/* The change view: the revset it is read again by, and what it shows. */
interface JjChangeModel { op: string; rev: string; show: JjShow }

/* ---------- the templates ---------- */
/* A template that prints FIELDS (template expressions) as one JSON array a line. */
const record = (fields: string[]) => `"[" ++ ${fields.map(f => `json(${f})`).join(' ++ "," ++ ')} ++ "]\\n"`;
const FLAGS = ['current_working_copy', 'root', 'empty', 'conflict', 'immutable', 'divergent'];
const LOG_TEMPLATE = record([
  'change_id', 'commit_id', 'change_id.shortest(8).prefix()', 'change_id.shortest(8).rest()', 'stringify(commit_id.short(8))',
  'stringify(bookmarks.join(" "))', 'stringify(tags.join(" "))', ...FLAGS,
  'author.name()', 'stringify(author.timestamp().format("%Y-%m-%d"))', 'description.first_line()',
]);
const ISO = '"%Y-%m-%dT%H:%M:%S%:z"';
const SHOW_TEMPLATE = record([
  'change_id', 'commit_id', 'parents.map(|c| c.commit_id())', 'parents.map(|c| c.change_id())',
  'stringify(bookmarks.join(" "))', 'stringify(tags.join(" "))',
  'author.name()', 'author.email()', `stringify(author.timestamp().format(${ISO}))`,
  'committer.name()', 'committer.email()', `stringify(committer.timestamp().format(${ISO}))`,
  'description', ...FLAGS,
]);

function failed(x: EdProcExit, what: string): never {
  const why = x.error || (x.timedOut ? 'it took too long' : x.truncated ? 'its output was too long' : x.stdoutComplete === false ? 'its output was incomplete' : `exit ${x.code}`);
  return signal('process-error', `${what} failed (${why}): see *vc-process*`) as never;
}
/* One line of a template's output as an array of N values, each of the type TYPES says ('s' string, 'b'
   boolean, 'l' list of strings); null when it is not that. */
function fieldsOf(line: string, types: string): unknown[] | null {
  let a: unknown;
  try { a = JSON.parse(line); } catch (e) { return null; }
  if (!Array.isArray(a) || a.length !== types.length) return null;
  for (let i = 0; i < a.length; i++) {
    const t = types[i], v = a[i];
    if (t === 's' ? typeof v !== 'string' : t === 'b' ? typeof v !== 'boolean' : !(Array.isArray(v) && v.every(x => typeof x === 'string'))) return null;
  }
  return a;
}
const unreadable = (what: string) => signal('process-error', `${what} printed what Edwin cannot read (see *vc-process*)`) as never;

/* ---------- reading ---------- */
/* Read one bounded prefix, decode one stream slice at a time. Do not pipe an unbounded
   `jj log` into a cursor: jj could have printed the rest before the next key arrives. */
const LOG_LABELS = [' ', '  ', '@', '×', '◆', '○', '??', 'root()', '(conflict)', '(empty)', '(no description set)'];
interface IssuedChange { index: number; row: EdViewRow; commit: string; change: string; rev: string; data: SchemeValue[]; mask: number }
const issuedRows = new WeakMap<SchemeValue[], IssuedChange>();
const invalidRow = (): never => signal('user-error', 'Expected the issued jj log row and its column plan');
function logRecord(line: string): SchemeValue[] {
  const f = fieldsOf(line, 'sssssssbbbbbbsss') as SchemeValue[] | null;
  if (!f || !COMMIT.test(f[1] as string) || !CHANGE.test(f[0] as string) ||
      f[4] !== (f[1] as string).slice(0, 8) || !(f[2] as string).length ||
      !(f[0] as string).startsWith((f[2] as string) + (f[3] as string))) return unreadable('jj log');
  return f;
}
type LogLayout = { cols: (number | string)[]; faces: number[] };
function logLayout(c: IssuedChange, parts: SchemeValue): LogLayout {
  if (!Array.isArray(parts) || parts.length > 64 || parts.length % 2) return invalidRow();
  const cols: LogLayout['cols'] = [], faces: number[] = [];
  let fields = 0;
  for (let k = 0; k < parts.length; k += 2) {
    const col = parts[k], face = parts[k + 1];
    if (typeof col === 'number') {
      if (!Number.isInteger(col) || col < 0 || col >= c.data.length || typeof c.data[col] !== 'string' || fields & (1 << col)) return invalidRow();
      fields |= 1 << col;
    } else if (typeof col !== 'string' || !LOG_LABELS.includes(col)) return invalidRow();
    if (!(face === false || face instanceof L.Sym && Object.hasOwn(F, face.name))) return invalidRow();
    cols.push(col); faces.push(face === false ? 0 : F[face.name as keyof typeof F]);
  }
  // The visit prefix must contain the issued ID *columns*, not similar printed text.
  const d = c.data, node = d[5] ? '@' : d[8] ? '×' : d[9] ? '◆' : '○', afterId = d[10] ? 5 : 4;
  if (cols[0] !== node || cols[1] !== ' ' || cols[2] !== 0 || cols[3] !== 1 || d[10] && cols[4] !== '??' ||
      cols[afterId] !== ' ' || cols[afterId + 1] !== 2 || cols[afterId + 2] !== ' ') return invalidRow();
  return { cols, faces };
}
function logLine(c: IssuedChange, { cols, faces }: LogLayout): LogLine {
  let text = '';
  const spans: VcSpans = [];
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i], s = typeof col === 'number' ? c.data[col] as string : col, start = text.length;
    text += s;
    if (text.length > 32768) return invalidRow();
    if (faces[i] && s) spans.push([start, text.length, faces[i]]);
  }
  return { rev: c.rev, change: c.change, commit: c.commit, text, spans, data: c.data };
}
class PresentedPage {
  readonly rows: SchemeValue[];
  readonly lines: LogLine[];
  constructor(rows: SchemeValue[], lines: LogLine[]) { this.rows = rows; this.lines = lines; }
  __print() { return '#<jj-log-page>'; }
}
// Render inside the bounded read loop, not in the final synchronous publication.
// Scheme chooses the layout from flags/presence; its decisions can be shared by
// all rows with that shape. It never gets a reference to the private fields.
L.D('%jj-log-present-page', 'ROWS LAYOUT', 'Present one issued jj log page using a synchronous Scheme layout per distinct field-presence vector.', ([rows, layout]: SchemeValue[]) => {
  if (!Array.isArray(rows) || !rows.length || rows.length > 64) return invalidRow();
  const choose = L.toFn(layout), layouts = new Map<number, LogLayout>();
  const n = rows.length, lines = new Array<LogLine>(n);
  for (let i = 0; i < n; i++) {
    const row = rows[i], c = Array.isArray(row) && issuedRows.get(row);
    if (!c) return invalidRow();
    let plan = layouts.get(c.mask);
    if (!plan) {
      plan = logLayout(c, L.callProc(choose, [c.data.map(Boolean)]));
      layouts.set(c.mask, plan);
    }
    lines[i] = logLine(c, plan);
  }
  return new PresentedPage(rows, lines);
});
class LogReader {
  private text?: string;
  private offset = 0;
  private queryLimit = 0;
  private extend = false;
  private child?: EdProc;
  private closed = false;
  private readonly issued: IssuedChange[] = [];
  private count = 0;
  private readonly previous?: JjLog;
  private readonly display: boolean;
  private more = false;
  private op?: string;
  readonly limit: number;
  readonly repo: VcRepo;
  constructor(repo: VcRepo, limit: number, display: boolean, previous?: JjLog) {
    this.repo = repo; this.previous = previous; this.display = display;
    this.limit = limit;
  }
  close() {
    this.closed = true; this.child?.kill('KILL'); this.text = undefined;
    for (const c of this.issued) issuedRows.delete(c.row);
    this.issued.length = 0;
  }
  finish(pages: SchemeValue): JjLog {
    if (!Array.isArray(pages) || pages.length > this.issued.length)
      return signal('user-error', 'Expected all issued jj log rows');
    const lines = this.previous ? this.previous.lines.slice(0, this.count) : new Array<LogLine>(this.count);
    let i = 0;
    for (const page of pages) {
      if (!(page instanceof PresentedPage) || page.rows.length !== page.lines.length ||
          i + page.lines.length > this.issued.length) return invalidRow();
      for (let j = 0; j < page.lines.length; j++, i++) {
        const c = this.issued[i], row = c.row, data = row[2], line = page.lines[j];
        // Check the private rendering and the mutable returned row independently.
        if (line.data !== c.data || page.rows[j] !== row || row.length !== 3 || row[0] !== c.rev || row[1] !== c.commit) return invalidRow();
        if (this.display) {
          if (data !== c.mask) return invalidRow();
        } else {
          if (!Array.isArray(data) || data.length !== c.data.length) return invalidRow();
          for (let k = 0; k < data.length; k++) if (data[k] !== c.data[k]) return invalidRow();
        }
        lines[c.index] = line;
      }
    }
    if (i !== this.issued.length) return invalidRow();
    if (!this.op) return unreadable('jj op log');
    return { op: this.op, lines, limit: this.limit, more: this.more };
  }
  async read(limit: number, ms: number) {
    const buffered = this.readBuffered(limit, ms);
    if (buffered) return buffered;
    // Display commands explicitly request a complete prefix. A standalone
    // cursor pays only for the rows requested by this pull plus one lookahead.
    const cap = this.display ? this.limit : Math.min(this.limit, this.count + limit);
    const out: string[] = [];
    if (this.op) await requireOp(this.repo, this.op);
    else this.op = await currentOp(this.repo);
    if (this.closed) return signal('stale-view-stream', 'Closed jj log');
    const p = await Vc.start(this.repo, ['log', '--no-graph', '--limit', String(cap + 1), '-T', LOG_TEMPLATE, ...snapshot(this.op)],
      { ...READ, maxBytes: Math.min(MAX_BYTES, (cap + 1) * 32769), onOut: s => out.push(s) });
    if (this.closed) { p.kill('KILL'); return signal('stale-view-stream', 'Closed jj log'); }
    this.child = p;
    try { p.closeStdin(); } catch (e) { p.kill('KILL'); throw e; }
    const x = await p.exit;
    this.child = undefined;
    if (this.closed) return signal('stale-view-stream', 'Closed jj log');
    if (x.code !== 0 || x.error || x.truncated || x.timedOut || x.stdoutComplete === false) failed(x, 'jj log');
    const text = out.join('');
    // jj has no topological offset. The structured records already consumed
    // (including @, bookmarks and every other field) must be byte-for-byte
    // equal before extending a raw cursor. Never compare the display text.
    if (this.text !== undefined && !text.startsWith(this.text.slice(0, this.offset)))
      return signal('stale-view-stream', 'The jj log prefix changed while reading');
    this.text = text; this.queryLimit = cap; this.extend = false;
    return this.readBuffered(limit, ms)!;
  }
  private issue(f: SchemeValue[]): EdViewRow | undefined {
    const change = f[0] as string, commit = f[1] as string, rev = revOf(commit);
    const index = this.count++, previous = this.previous?.lines[index];
    // A commit alone is insufficient: movable bookmarks and @ can change.
    if (previous && previous.rev === rev && previous.commit === commit && previous.data.every((x, k) => f[k + 2] === x)) return;
    const data = f.slice(2);
    let mask = 0;
    for (let k = 0; k < data.length; k++) {
      if (data[k]) mask |= 1 << k;
      if (k >= 3 && typeof data[k] === 'string') data[k] = shown(data[k] as string);
    }
    // Raw cursors expose the fields. UI rows need only their layout shape;
    // both retain and check the same private IDs, fields and ordered row.
    const row: EdViewRow = [rev, commit, this.display ? mask : data.slice()];
    const c = { index, rev, change, commit, data, mask, row };
    this.issued.push(c); issuedRows.set(row, c);
    return row;
  }
  readBuffered(limit: number, ms: number) {
    if (this.closed) return signal('stale-view-stream', 'Closed jj log');
    const text = this.text;
    if (text === undefined || this.extend) return undefined;
    const deadline = performance.now() + ms, rows: EdViewRow[] = [];
    let payload = 0;
    while (this.offset < text.length && (rows.length < limit || this.count === this.queryLimit)) {
      const end = text.indexOf('\n', this.offset), chars = end - this.offset;
      if (end < 0 || chars > 32768) return unreadable('jj log');
      // Compact receipts do not carry descriptions. Still bound the amount
      // of private row text that one synchronous presentation can process.
      if (this.count < this.queryLimit && rows.length && payload + chars > 32768) break;
      const f = logRecord(text.slice(this.offset, end));
      if (this.count === this.queryLimit) {
        if (end + 1 !== text.length) return unreadable('jj log');
        if (this.queryLimit < this.limit) this.extend = true; // Requery from zero; offset excludes the lookahead.
        else { this.offset = end + 1; this.more = true; }
        break;
      }
      this.offset = end + 1;
      const row = this.issue(f);
      if (row) { rows.push(row); payload += chars; }
      if (performance.now() >= deadline) break;
    }
    return { rows, done: !this.extend && this.offset === text.length };
  }
}

/* Read the issued commit, including its workspace flags, parents, diff and conflicts, at a single operation. */
async function readShow(r: VcRepo, rev: string, op: string, visibleOnly = false): Promise<JjShow> {
  const hx = await Vc.run(r, ['log', '--no-graph', '--limit', '2', '-r', visibleOnly ? rev + ' & ::visible_heads()' : rev, '-T', SHOW_TEMPLATE, ...snapshot(op)], READ);
  if (hx.code !== 0 || hx.truncated || hx.error || hx.timedOut || hx.stdoutComplete === false) failed(hx, 'jj log');
  const ls = hx.out.split('\n').filter(l => l);
  if (ls.length !== 1) signal('user-error', ls.length ? 'That change is divergent: it names more than one commit' : 'No such change');
  const f = fieldsOf(ls[0], 'ssllsssssssssbbbbbb'), n = f ? (f[2] as string[]).length : 0;
  if (!f || !CHANGE.test(f[0] as string) || !COMMIT.test(f[1] as string) || revOf(f[1] as string) !== rev ||
      !(f[2] as string[]).every(p => COMMIT.test(p)) || (f[3] as string[]).length !== n ||
      !(f[3] as string[]).every(p => CHANGE.test(p))) return unreadable('jj log');
  const [change, commit, parents, parentChanges, bookmarks, tags, an, ae, authorDate, cn, ce, committerDate, description, current, root, empty, conflict, immutable, divergent] = f as [string, string, string[], string[], string, string, string, string, string, string, string, string, string, boolean, boolean, boolean, boolean, boolean, boolean];
  const s: JjShow = {
    change, commit, parents, parentChanges, bookmarks, tags, author: `${an} <${ae}>`, authorDate, committer: `${cn} <${ce}>`, committerDate,
    description: description.replace(/\s+$/, ''), current, root, empty, conflict, immutable, divergent, files: [], note: null,
  };
  const dx = await Vc.run(r, ['diff', '--git', '-r', rev, ...snapshot(op)], READ);
  if (dx.truncated) s.note = `the diff is not shown: it is larger than ${MAX_BYTES / 1024 / 1024} MiB`;
  else if (dx.code !== 0 || dx.error || dx.timedOut || dx.stdoutComplete === false) failed(dx, 'jj diff');
  else {
    try { s.files = VcDiff.parse(dx.out); }
    catch (e) { s.note = e instanceof RangeError ? e.message : 'the diff is not shown: Edwin cannot read what jj printed (see *vc-process*)'; }
  }
  /* An unresolved merge may have no diff against its merged parents. Read its live conflict paths separately. */
  if (s.current && s.conflict) s.conflicts = await readConflicts(r, rev, op);
  return s;
}

async function readConflicts(r: VcRepo, rev: string, op: string): Promise<Set<string>> {
  const x = await Vc.run(r, ['file', 'list', '-r', rev, '-T', `if(conflict, ${record(['path'])})`, ...snapshot(op)], READ);
  if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false) failed(x, 'jj file list');
  const paths = new Set<string>();
  for (const line of x.out.split('\n')) if (line) {
    const f = fieldsOf(line, 's');
    if (!f || !f[0]) return unreadable('jj file list');
    paths.add(f[0] as string);
  }
  return paths;
}

/* ---------- drawing ---------- */
/* r's source mark is the host's (%jj-rebase-mark) and changes without fetching the log. */
function drawLog(g: JjLog, r: VcRepo, d: VcDrawer) {
  const heading = `Changes in ${shown(r.root)} (last jj snapshot)`;
  d.line('heading', heading, [[0, heading.length, F.SECTION]]);
  const mark = sources.get(r.root)?.rev;
  for (const l of g.lines) {
    const marked = l.rev === mark;
    d.line(l.commit, marked ? l.text + ' [rebase source]' : l.text,
      marked ? [...l.spans, [l.text.length + 1, l.text.length + ' [rebase source]'.length, F.REMOVED]] : l.spans, { show: l.rev });
  }
  if (g.more) {
    const t = g.limit === MAX_CHANGES ? `(showing the first ${MAX_CHANGES} changes)` : `(more: + or RET here reads the next ${PAGE})`;
    d.line('more', t, [[0, t.length, F.DIM]], { more: g.limit < MAX_CHANGES });
  }
}

/* The change view's lines: the header, its values at column COL, the description indented, then the diff a section
   per file. */
const COL = 11;
const LABEL: Record<VcDiffStatus, string> = { modified: 'modified', added: 'new file', deleted: 'deleted', renamed: 'renamed', copied: 'copied', unmerged: 'unmerged' };
function drawShow(m: JjChangeModel, _r: VcRepo, d: VcDrawer) {
  const s = m.show, lab = (l: string) => l.padEnd(COL), dim = (n: number): [number, number, number] => [0, n, F.DIM];
  d.line('change', `${lab('Change:')}${s.change}${s.divergent ? ' (divergent)' : ''}`, [dim(7), [COL, COL + s.change.length, F.REMOTE]]);
  d.line('commit', `${lab('Commit:')}${s.commit}`, [dim(7), [COL, COL + s.commit.length, F.HASH]]);
  s.parents.forEach((p, k) => {
    const l = k ? '' : s.parents.length > 1 ? 'Parents:' : 'Parent:', ch = s.parentChanges[k].slice(0, 8);
    d.line('parent' + k, `${lab(l)}${ch} ${p}`, [dim(l.length), [COL, COL + ch.length, F.REMOTE], [COL + ch.length + 1, COL + ch.length + 1 + p.length, F.HASH]], { show: revOf(p) });
  });
  if (s.bookmarks) d.line('bookmarks', `${lab('Bookmarks:')}${shown(s.bookmarks)}`, [dim(10), [COL, COL + shown(s.bookmarks).length, F.BRANCH]]);
  if (s.tags) d.line('tags', `${lab('Tags:')}${shown(s.tags)}`, [dim(5), [COL, COL + shown(s.tags).length, F.BRANCH]]);
  const states = [s.current && 'working copy', s.root && 'root', s.immutable && 'immutable', s.empty && 'empty', s.conflict && 'conflict'].filter(x => x) as string[];
  if (states.length) d.line('states', `${lab('State:')}${states.join(', ')}`, [dim(6)]);
  if (!s.root) {
    d.line('author', `${lab('Author:')}${shown(s.author)} ${s.authorDate}`, [dim(7)]);
    if (s.committer !== s.author || s.committerDate !== s.authorDate) d.line('committer', `${lab('Committer:')}${shown(s.committer)} ${s.committerDate}`, [dim(10)]);
  }
  d.line('end:head', '');
  const desc = s.description || (s.root ? '' : '(no description set)');
  if (desc) {
    desc.split('\n').forEach((l, k) => { const t = l ? '    ' + shown(l) : ''; d.line('m' + k, t, k ? [] : [[0, t.length, s.description ? F.SECTION : F.DIM]]); });
    d.line('end:message', '');
  }
  if (s.note) d.line('note', `(${s.note})`, [[0, s.note.length + 2, F.DIM]]);
  const conflicts = s.conflicts && new Set(s.conflicts);
  for (const f of s.files) {
    const path = (f.newPath ?? f.oldPath)!, orig = f.status === 'renamed' || f.status === 'copied' ? f.oldPath : null;
    const lb = LABEL[conflicts?.delete(path) ? 'unmerged' : f.status] + (f.binary ? ' (binary)' : f.oldMode && f.newMode && f.oldMode !== f.newMode ? ` (${f.oldMode} -> ${f.newMode})` : '');
    const { text, spans } = VcView.fileHeading(lb, path, orig);
    const lossy = f.notUtf8 || path.includes('�');
    d.section(lossy ? `lossy:${f.header[0]}` : 'f:' + path, text, spans, f.hunks.length > 0, () => VcView.hunks(d, lossy ? '' : path, f.hunks),
      { visit: lossy ? undefined : { path, line: 1 }, revisionFile: f });
  }
  if (conflicts) for (const path of conflicts) {
    const { text, spans } = VcView.fileHeading(LABEL.unmerged, path, null);
    d.section('f:' + path, text, spans, false, () => {}, { visit: path.includes('\ufffd') ? undefined : { path, line: 1 } });
  }
}

/* ---------- the buffers ---------- */
function refused() {
  const why = Ed.proc.refusal();
  if (why) signal('process-error', why);
}

const CHANGE_VIEW: VcViewKind = {
  name: 'jj-change', mode: 'jj-change-mode',
  draw: (m, r, d) => drawShow(m as JjChangeModel, r, d),
  read: async (r, m) => {
    const { rev } = m as JjChangeModel, op = await currentOp(r), show = await readShow(r, rev, op, true);
    await requireOp(r, op);
    return { rev, show, op };
  },
  show: (_r, rev) => showChange(target(), rev),
  checkVisit: () => verify(target()),
};
/* Each frame owns its display. Keep the version and row identities outside the buffer
   and never discover an authoritative display by its name, mode or mutable Scheme data. */
interface LogDisplay {
  frame: EdFrameState; buffer: EdBuffer; repo: VcRepo; kind: VcViewKind; model: JjLog; version: number;
}
const logs = new WeakMap<EdBuffer, LogDisplay>();
const frame = () => E.frame ?? E.implicit;
function checkedLog(b: EdBuffer, owner = frame()): LogDisplay {
  const v = logs.get(b);
  if (!v || !Ed.bufferLive(b) || owner !== v.frame || b.mode !== 'jj-log-mode' || b.ver !== v.version ||
      b.file || b.shared || b.excerpt || b.excerptList || b.restriction || !b.readOnly ||
      VcView.model(b, v.kind) !== v.model) return signal('user-error', 'Not the unchanged jj log of this frame');
  Ed.checkWorktreeRepo(v.repo);
  return v;
}
function openLogFor(r: VcRepo, owner: EdFrameState) {
  for (const b of E.buffers) {
    const v = logs.get(b);
    if (v?.repo.root === r.root && v.frame === owner) return v;
  }
}
function logKind(): VcViewKind {
  return {
    name: 'jj-log', mode: 'jj-log-mode',
    draw: (m, r, d) => drawLog(m as JjLog, r, d),
    async read(repo, old) {
      const previous = old as JjLog, reader = new LogReader(repo, previous.limit, true, previous);
      try {
        const pages: SchemeValue[] = [];
        for (;;) {
          const p = await reader.read(64, 4);
          if (p.rows.length) pages.push(L.call('worktree--jj-present-page', [p.rows]));
          if (p.done) {
            const m = reader.finish(pages);
            await requireOp(repo, m.op);
            return m;
          }
          await Ed.yieldCommand();
        }
      } finally { reader.close(); }
    },
    show: async (_r, rev) => {
      const pin = target();
      if (rev !== pin.rev) return signal('user-error', 'Stale jj log row');
      return showChange(pin, rev);
    },
    more: () => Ed.callWithEditorIO(intern('jj-log-more'), []) as Promise<false>,
  };
}

/* RET never follows a rewrite. A parent link comes from the same operation as its change header. */
async function showChange(pin: ChangeTarget, rev: string): Promise<false> {
  const { r, op, check } = pin, owner = frame();
  await verify(pin);
  const s = await readShow(r, rev, op);
  await requireOp(r, op);
  Ed.withCommandFrame(owner, () => {
    check();
    const open = E.buffers.find(b => b.mode === CHANGE_VIEW.mode && Ed.vcViewRepo!(b)?.root === r.root);
    const was = open ? VcView.model(open, CHANGE_VIEW) as JjChangeModel : null;
    VcView.open(r, CHANGE_VIEW, { rev, show: s, op }, !was || was.show.commit !== s.commit);
  });
  return false;
}

function logProvider(ctx: EdWorktreeContext, filter: SchemeValue, display = false): EdWorktreeSource {
  const { repo: r, frame: owner, origin } = ctx;
  const prior = openLogFor(r, owner);
  if (origin.mode === 'jj-log-mode' && prior?.buffer !== origin) checkedLog(origin, owner);
  if (prior) checkedLog(prior.buffer, owner);
  const version = prior?.version;
  const delta = Array.isArray(filter) && filter.length === 2 && (display || filter[0] === intern('since-display'));
  if (delta && prior?.buffer !== origin) return signal('user-error', 'An incremental jj log needs its own issued display');
  const requested = delta ? filter[1] : display ? false : filter;
  const limit = requested === false ? prior?.model.limit ?? PAGE :
    delta ? requested : Array.isArray(filter) && filter.length === 1 ? filter[0] : false;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CHANGES)
    return signal('user-error', `Expected a jj log row limit from 1 to ${MAX_CHANGES}`);
  const reader = new LogReader(r, limit, display, delta ? prior!.model : undefined);
  return {
    requireExhausted: true,
    read: (n, ms) => reader.read(n, ms),
    readBuffered: (n, ms) => reader.readBuffered(n, ms),
    close() { reader.close(); },
    publish(...args) {
      if (args.length !== 1) return signal('user-error', 'Expected one jj log presentation');
      const m = reader.finish(args[0]);
      if (prior !== openLogFor(r, owner) || prior && checkedLog(prior.buffer, owner).version !== version)
        return signal('user-error', 'The jj log changed while reading');
      if (ctx.win.dedicated && ctx.win.buffer !== prior?.buffer)
        return signal('dedicated-window', 'Cannot rebind a dedicated window');
      const kind = prior?.kind ?? logKind();
      const b = VcView.open(r, kind, m, !prior);
      logs.set(b, { frame: owner, buffer: b, repo: r, kind, model: m, version: b.ver });
      Ed.worktreeDisplay.verify(b, r, fork => requireOp(fork, m.op), owner);
      return b;
    },
  };
}
(Ed.worktreeProviders ??= {})['jj:status'] = (ctx, filter) => logProvider(ctx, filter,
  Array.isArray(filter) && filter[0] === intern('display') && (filter.length === 1 || filter.length === 2));
Ed.worktreeProviders['jj:log'] = logProvider;
L.D('%jj-log-page', '', 'The unchanged jj log’s row limit and the cap on its next page, or #f at the end.', () => {
  refused();
  const m = checkedLog(cur()).model;
  return [m.limit, m.more && m.limit < MAX_CHANGES ? MAX_CHANGES : false];
});

L.D('%jj-compare-row', '', 'Issue comparison sources bound to the exact jj change file row and operation.', (args: SchemeValue[]) => {
  if (args.length) return signal('wrong-number-of-arguments', '%jj-compare-row');
  refused();
  const b = cur(), { op, show: s } = VcView.model(b, CHANGE_VIEW) as JjChangeModel;
  const { repo, path, file, selection } = VcView.fileSelection(b, CHANGE_VIEW);
  const conflicted = s.current && (s.conflicts?.has(path) || file?.status === 'unmerged');
  if (!file && !conflicted) return signal('user-error', 'No file at point');
  // The actual section supplied `file`; refuse if another patch claims the
  // same decoded name, even though its row occupies a different section.
  if (s.files.some(f => f !== file && (f.newPath ?? f.oldPath) === path))
    return signal('user-error', `Ambiguous file at point: ${shown(path)}`);
  /* The Git patch parser treats a trailing tab in a side header as a separator, not part of the name. */
  if (path.includes('\ufffd') || file?.notUtf8 || file?.oldPath?.includes('\ufffd')
    || file?.header.some(l => (l.startsWith('--- ') || l.startsWith('+++ ')) && l.endsWith('\t')))
    return signal('user-error', `Cannot compare a file with a lossy name: ${shown(path)}`);
  if (file?.newMode && !/^100[0-7]{3}$/.test(file.newMode))
    return signal('user-error', `${shown(path)} is not a regular file in this change`);
  const verify = (r: VcRepo) => requireOp(r, op);
  const alternatives: SchemeValue[] = [intern(!s.current ? 'jj-revision' : conflicted ? 'jj-conflict' : 'jj-current')];
  if (conflicted) alternatives.push(L.list(intern('conflict'), EdSideDiffVc.issue(repo, path, { kind: 'conflict' }, selection, path, verify)));
  const parent = s.parents[0];
  if (s.current && parent) {
    const original = file?.status === 'renamed' || file?.status === 'copied' ? file.oldPath ?? path : path;
    alternatives.push(L.list(intern('parent'), EdSideDiffVc.issue(repo, path, { kind: 'revision', rev: revOf(parent), label: 'first parent' }, selection, original, verify)));
  }
  if (!s.current) alternatives.push(L.list(intern('revision'), EdSideDiffVc.issue(repo, path,
    { kind: 'revision', rev: revOf(s.commit), label: s.commit.slice(0, 12) }, selection, path, verify)));
  return L.list(...alternatives);
});

/* ---------- operations on a change ---------- */
/* What the operations read of a change: its ids, its shortest id, its whole description, whether it is immutable,
   and its parents' descriptions and whether each is immutable. */
const INFO_TEMPLATE = record(['change_id', 'commit_id', 'stringify(change_id.shortest(8))', 'description', 'immutable', 'parents.map(|c| c.description())', 'parents.map(|c| stringify(c.immutable()))', 'divergent']);
interface JjInfo { change: string; commit: string; short: string; description: string; immutable: boolean; parents: string[]; parentsImmutable: boolean[]; divergent: boolean }
/* An operation's run: its output is only said, never read. */
const OP = { timeout: 120000, maxBytes: 1024 * 1024, lossy: true };
/* A fetch or push reaches a remote: so long at most, its error output in *vc-process* as it comes. */
const REMOTE = { timeout: 1800000, maxBytes: 1024 * 1024, lossy: true, progress: true };

async function readInfo(r: VcRepo, rev: string, op: string): Promise<JjInfo> {
  const x = await Vc.run(r, ['log', '--no-graph', '--limit', '2', '-r', rev, '-T', INFO_TEMPLATE, ...snapshot(op)], READ);
  if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false) failed(x, 'jj log');
  const ls = x.out.split('\n').filter(l => l);
  if (ls.length !== 1) signal('user-error', ls.length ? 'That change is divergent: it names more than one commit' : 'No such change');
  const f = fieldsOf(ls[0], 'ssssbllb');
  if (!f || !CHANGE.test(f[0] as string) || !COMMIT.test(f[1] as string) || !/^[k-z]{1,64}$/.test(f[2] as string)) return unreadable('jj log');
  const [change, commit, short, description, immutable, parents, flags, divergent] = f as [string, string, string, string, boolean, string[], string[], boolean];
  if (flags.length !== parents.length || !flags.every(x => x === 'true' || x === 'false')) return unreadable('jj log');
  return { change, commit, short, description, immutable, parents, parentsImmutable: flags.map(x => x === 'true'), divergent };
}
const subjectOf = (description: string) => shown(description.split('\n')[0]) || '(no description set)';
const named = (i: JjInfo) => `${i.short} ${subjectOf(i.description)}`;
function mutable(i: JjInfo, doing: string) {
  if (i.immutable) signal('user-error', `${named(i)} is immutable: jj does not ${doing} it`);
}

/* The change an operation acts on, and its workspace: in the log, the change on the line at point; in the change
   view, the change it shows. Always a revset Edwin built (revOf), checked again here. */
interface ViewPin { r: VcRepo; op: string; check(): void }
interface ChangeTarget extends ViewPin { rev: string; info(): Promise<JjInfo> }
async function verify(pin: ViewPin, saveSnapshot = false) {
  pin.check(); await requireOp(pin.r, pin.op, saveSnapshot); pin.check();
}
function viewPin() {
  refused();
  const b = cur(), owner = frame(), w = owner.sel, tab = owner.tab, pt = b.pt, version = b.ver, mode = b.mode;
  const binding = w?.displayBinding;
  if (mode !== 'jj-log-mode' && mode !== CHANGE_VIEW.mode) return signal('user-error', 'Not a jj log or change buffer') as never;
  Ed.worktreeDisplay.require(b);
  const log = mode === 'jj-log-mode' ? checkedLog(b) : undefined;
  const kind = log?.kind ?? CHANGE_VIEW, model = log?.model ?? VcView.model(b, kind) as JjChangeModel;
  const r = log?.repo ?? Ed.vcViewRepo!(b)!;
  const check = () => {
    if (owner !== E.implicit && !Ed.frameLive(owner) || !Ed.bufferLive(b) || !w || w.buffer !== b || owner.sel !== w || owner.tab !== tab || w.displayBinding !== binding ||
        b.ver !== version || b.pt !== pt || b.mode !== mode || !b.readOnly ||
        b.file || b.shared || b.excerpt || b.excerptList || b.restriction || Ed.vcViewRepo!(b) !== r || VcView.model(b, kind) !== model)
      return signal('user-error', 'The jj view or row changed; nothing done');
    Ed.worktreeDisplay.require(b); Ed.checkWorktreeRepo(r);
  };
  check();
  return { r, op: model.op, model, check };
}
function target(): ChangeTarget {
  const pin = viewPin(), b = cur(), m = pin.model;
  const line = 'lines' in m ? m.lines[Ed.lineNoB(b, b.pt) - 2] : m.show;
  if (!line) return signal('user-error', 'No change at point');
  const rev = revOf(line.commit);
  if ('lines' in m && VcView.at(b, checkedLog(b).kind)?.show !== rev) return signal('user-error', 'No change at point');
  return { ...pin, rev, async info() {
    await verify(pin);
    const i = await readInfo(pin.r, rev, pin.op);
    pin.check();
    if (revOf(i.commit) !== rev) return unreadable('jj log');
    return i;
  } };
}

/* B as the write interface sees it (src/vc-write.ts): the change on point's line in the log, or the change the
   change view shows, and the change view's files, valid while B shows the model it showed when this was taken. */
/* The workspace each view a plan was made in showed, so that the views can be read again after its write even
   when that view was killed meanwhile. */
const planned = new WeakMap<EdBuffer, VcRepo>();
/* the buffer each view as the write interface sees it was taken of */
const viewBuffers = new WeakMap<VcWriteView, EdBuffer>();
(Ed.vcWriteViews ??= {}).jj = b => {
  if (b.mode !== 'jj-log-mode' && b.mode !== CHANGE_VIEW.mode) return null;
  const pin = viewPin(), m = pin.model, kind = 'lines' in m ? checkedLog(b).kind : CHANGE_VIEW, version = b.ver;
  planned.set(b, pin.r);
  const view: VcWriteView = {
    repo: pin.r,
    op: pin.op,
    listing: () => Ed.bufferLive(b) && b.ver === version && b.mode === kind.mode && VcView.model(b, kind) === m &&
      (logs.get(b)?.repo ?? Ed.vcViewRepo?.(b)) === pin.r,
    rows(k, selection) {
      /* the files of the change view's line at point, or of its Visual selection (which it then leaves) */
      if (k === 'file') {
        if (kind !== CHANGE_VIEW) return [];
        const rows = selection ? EvilCore.stateOf(b) === 'visual' ? VcView.selected(b, CHANGE_VIEW) : [] : [VcView.at(b, CHANGE_VIEW)];
        return [...new Set(rows.map(x => x?.visit?.path).filter((p): p is string => !!p))].map(p => ({ value: p, label: Vc.pathLabel(p) }));
      }
      if (k !== 'change' || selection) return [];
      const line = 'lines' in m ? m.lines[Ed.lineNoB(b, b.pt) - 2] : m.show;
      if (!line || 'lines' in m && VcView.at(b, kind)?.show !== revOf(line.commit)) return [];
      return [{ value: revOf(line.commit), label: line.change.slice(0, 12) }];
    },
  };
  viewBuffers.set(view, b);
  return view;
};

/* Read R's log and change view again, one after the other: a change view whose change is gone (abandoned,
   squashed away) is killed. */
/* Read again the views of the workspace at ROOT through one still open, the repository a killed view held being
   closed with it. */
async function rereadRoot(root: string) {
  for (const b of E.buffers) {
    const r = logs.get(b)?.repo ?? (b.mode === CHANGE_VIEW.mode ? Ed.vcViewRepo?.(b) : undefined);
    if (r?.vcs === 'jj' && r.root === root) return reread(r);
  }
}
async function reread(r: VcRepo) {
  const owner = frame();
  let fresh: JjLog | undefined;
  for (const b of E.buffers) {
    const v = logs.get(b);
    if (!v || v.repo.root !== r.root) continue;
    try {
      checkedLog(b, v.frame);
      const version = v.version;
      const updated = await v.kind.read(v.repo, v.model) as JjLog;
      if (checkedLog(b, v.frame) !== v || v.version !== version) continue;
      v.model = updated; VcView.redraw(b, updated); v.version = b.ver;
      Ed.worktreeDisplay.reset(b); // kind.read verified the complete new log before it was installed.
      if (v.frame === owner) fresh = updated;
    } catch (e) { Ed.reportError(e); }
  }
  for (const b of E.buffers.filter(b => b.mode === CHANGE_VIEW.mode && Ed.vcViewRepo?.(b)?.root === r.root)) {
    const old = VcView.model(b, CHANGE_VIEW) as JjChangeModel, version = b.ver;
    try {
      // Following our own completed operation may select a successor, but only from fresh,
      // unambiguous rows of the log we just reissued. A visit never resolves a change ID.
      let next: LogLine | undefined;
      if (fresh) for (const l of fresh.lines) if (l.change === old.show.change) {
        if (next || l.data[10]) { next = undefined; break; }
        next = l;
      }
      const rev = next?.rev ?? old.rev, op = fresh?.op ?? await currentOp(r);
      const show = await readShow(r, rev, op, true);
      await requireOp(r, op);
      if (Ed.bufferLive(b) && b.ver === version && VcView.model(b, CHANGE_VIEW) === old) {
        VcView.redraw(b, { rev, show, op });
      }
    }
    catch (e) {
      if (/No such change/.test(String(Ed.errorText(e))) && Ed.bufferLive(b) && b.ver === version) L.call('kill-buffer', [b]);
      else Ed.reportError(e);
    }
  }
}

/* jj's error, as it printed it: its `Error:` line, else its last line. */
function jjError(x: EdProcResult): string {
  const ls = x.err.split('\n').map(l => l.trim()).filter(l => l), e = ls.find(l => l.startsWith('Error:')) || ls[ls.length - 1];
  return e ? ': ' + shown(e.replace(/^Error: /, '')).slice(0, 200) : '';
}
/* Use the issued operation in the mutating child itself. A subsequent JJ operation cannot
   substitute another parent, set of descendants, bookmark or working-copy commit. JJ treats
   this like a concurrent operation: it does not check out the result. Let JJ's own stale-
   workspace recovery preserve any intervening disk edits and update the checkout separately. */
function pinnedArgs(op: string, args: string[]) {
  const end = args.indexOf('--'), boundary = end < 0 ? args.length : end;
  return [...args.slice(0, boundary), atOp(op), ...args.slice(boundary)];
}
const asText = (d: string) => (d ? d.replace(/\n*$/, '\n') : '\n');

/* ---------- rewriting: rebase, split, undo and redo ---------- */
/* The change r marked as a rebase's source, by workspace root: its revset and the operation it was marked at. Once
   r is on another change, the mark is no longer drawn and is taken by the jj-rebase plan made next in that view's
   listing (it ends there, whatever comes of the plan). */
const sources = new Map<string, { rev: string; op: string }>();
const taken = new Map<string, { rev: string; op: string; buffer: EdBuffer; listing(): boolean }>();
/* Draw R's open log again, its source mark as it is now. */
function markLog(r: VcRepo) {
  for (const b of E.buffers) {
    const v = logs.get(b);
    if (v?.repo.root === r.root) { checkedLog(b, v.frame); VcView.redraw(b); v.version = b.ver; }
  }
}

/* A file name as a jj fileset that names that file alone, from the workspace's root: root-file:"NAME", the name's
   \ and " escaped. A name with U+FFFD (read lossily: not UTF-8) or a control character is never given back. */
function fileset(p: string): string {
  if (/[\u0000-\u001f\u007f\ufffd]/.test(p)) signal('user-error', `${shown(p)}: Edwin does not give this name back to jj; split it from a terminal`);
  return `root-file:"${p.replace(/[\\"]/g, '\\$&')}"`;
}
/* The files the change REV changes now, each its name and, renamed or copied, the name it came from. */
async function filesOf(r: VcRepo, rev: string, op: string): Promise<{ path: string; source: string }[]> {
  const x = await Vc.run(r, ['log', '--no-graph', '--limit', '2', '-r', rev, '-T', '"[" ++ diff.files().map(|f| "[" ++ json(f.path()) ++ "," ++ json(f.source().path()) ++ "]").join(",") ++ "]\\n"', ...snapshot(op)], READ);
  if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false) failed(x, 'jj log');
  const ls = x.out.split('\n').filter(l => l);
  if (ls.length !== 1) signal('user-error', ls.length ? 'That change is divergent: it names more than one commit' : 'No such change');
  let a: unknown;
  try { a = JSON.parse(ls[0]); } catch (e) { return unreadable('jj log'); }
  if (!Array.isArray(a) || !a.every(f => Array.isArray(f) && f.length === 2 && f.every(x => typeof x === 'string'))) return unreadable('jj log');
  return (a as [string, string][]).map(([path, source]) => ({ path, source }));
}

/* One operation's id and description, read by the jj op command ARGS (op log, op show) with the template. */
async function readOp(r: VcRepo, args: string[]): Promise<{ id: string; description: string }> {
  const what = 'jj ' + args.slice(0, 2).join(' ');
  const x = await Vc.run(r, [...args, '--no-graph', '-T', record(['id', 'description'])], READ);
  if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false) failed(x, what);
  const ls = x.out.split('\n').filter(l => l), f = ls.length === 1 ? fieldsOf(ls[0], 'ss') : null;
  if (!f || !/^[0-9a-f]{128}$/.test(f[0] as string)) return unreadable(what);
  return { id: f[0] as string, description: f[1] as string };
}
/* @ refuses divergent operation heads instead of merging them during a read. Only an explicit write
   preflight snapshots disk edits: if that creates an operation, the old row cannot authorize a write. */
const headArgs = (saveSnapshot: boolean) => ['op', 'log', '--limit', '1', atOp('@'), ...(saveSnapshot ? [] : ['--ignore-working-copy'])];
/* MARK, when given, is written into the command line (which jj records in a snapshot it makes) and nowhere else;
   SPAWNED is given that command line. */
async function currentOp(r: VcRepo, saveSnapshot = false, mark?: string, spawned?: (argv: readonly string[]) => void): Promise<string> {
  const x = await Vc.run(r, [...headArgs(saveSnapshot), '--no-graph', '-T', mark ? `if(false, "${mark}") ++ id` : 'id'], { timeout: READ.timeout, maxBytes: 4096, spawned });
  if (x.code !== 0 || x.error || x.truncated || x.timedOut || x.stdoutComplete === false) failed(x, 'jj op log');
  if (x.out.length !== 128 || !/^[0-9a-f]+$/.test(x.out)) return unreadable('jj op log');
  return x.out;
}
async function requireOp(r: VcRepo, op: string, saveSnapshot = false, stale = 'The jj operation changed; refresh with g r before acting') {
  if (await currentOp(r, saveSnapshot) !== op) signal('stale-view-stream', stale);
}
/* The operation an undo or redo restored to, from its description `undo: restore to operation ID`, read back
   and checked to be ID. */
async function restoredTo(r: VcRepo, description: string, prefix: string): Promise<{ id: string; description: string }> {
  const to = description.slice(prefix.length);
  if (!/^[0-9a-f]{12,}$/.test(to)) return unreadable('jj op log');
  const op = await readOp(r, ['op', 'show', to, '--no-op-diff', ...snapshot(to)]);
  if (op.id !== to) return unreadable('jj op show');
  return op;
}
/* The operation jj undo would undo, with jj's last operation's id, and how to name it. That is the last operation
   (`last`), unless it is an undo itself: then jj undo goes further back and undoes the operation that undo
   restored to, the one whose state the workspace is in (jj's cli/src/commands/undo.rs), so that one is read
   (`again`). A redo is undone as any operation, but named by the operation it did again (`redo`): its own
   description is only that operation's full id. */
async function undoTarget(r: VcRepo): Promise<{ head: string; op: { id: string; description: string }; how: 'last' | 'again' | 'redo' }> {
  const head = await readOp(r, headArgs(false));
  if (head.description.startsWith('undo: restore to operation ')) return { head: head.id, op: await restoredTo(r, head.description, 'undo: restore to operation '), how: 'again' };
  if (head.description.startsWith('redo: restore to operation ')) return { head: head.id, op: await restoredTo(r, head.description, 'redo: restore to operation '), how: 'redo' };
  return { head: head.id, op: head, how: 'last' };
}
/* ---------- jj's writes from its views: operation kinds of the write interface ----------
   The commands are Scheme (scm/worktree-jj.scm), through vc-write-prepare and vc-write-commit! (src/vc-write.ts).
   Each kind runs on the change a jj view issued (none for redo and undo), pinned with --at-operation to the
   operation that view's listing was read at (undo: jj's head, see there); its witness is that operation, read
   with a snapshot of the working copy right before the child, so a file written or a jj operation made since
   refuses it as stale. new, edit, redo, describe, squash and split are plain; abandon, rebase and undo are
   destructive: prepare refuses a plan already stale, and the host asks the plan's question fresh. Some first
   offer to save the workspace's changed buffers, as they were at prepare; describe, squash (when both changes have
   a description) and split first take a message the user writes in the host's buffer. Then jj's stale-workspace
   recovery brings the checkout up to the new operation. */
/* A child that ended without finishing: the write interface makes it unknown. */
const cut = (x: EdProcResult) => !!(x.timedOut || x.signal || x.truncated || x.stdoutComplete === false);
/* What a kind's PLAN reads for its write: the argv, given the message when it takes one (on stdin with STDIN); the
   question when it asks one (the plan is then destructive), the operation it is pinned to when not the view's
   (undo), and what its witness says when it finds the plan stale. */
interface JjPlan {
  args(message?: string): string[]; stdin?: boolean; message?: VcWriteMessage; question?: string; op?: string; stale?: string;
  /* a remote kind's: its class (outward asks its question only without the starting key), its job's name, a witness
     of its own beside the operation (signalling stale), and its outcome after jj's exit */
  class?: VcWriteClass; name?: string; check?(): Promise<void>; done?(x: EdProcResult): VcWriteOutcome; failed?(x: EdProcResult): VcWriteOutcome;
}
type JjPlanner = (r: VcRepo, op: string, operands: VcWriteOperand[], names: string[]) => Promise<JjPlan>;
/* The working-copy commit of the workspace at operation OP. */
async function workingCopyAt(r: VcRepo, op: string): Promise<string> {
  const x = await Vc.run(r, ['log', '--no-graph', '--limit', '2', '-r', '@', '-T', 'commit_id ++ "\\n"', ...snapshot(op)], READ);
  if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false) failed(x, 'jj log');
  return COMMIT.test(x.out.trim()) ? x.out.trim() : unreadable('jj log');
}
/* What jj records of the command line ARGV (its attributes; cli_util.rs, command_args_to_transaction_attribute):
   `jj`, then each argument after the program as it is when it is made of [A-Za-z0-9,-./:@_] alone, else in single
   quotes with each ' as \'. */
const jjArgs = (argv: readonly string[]) =>
  'args: ' + ['jj', ...argv.slice(1).map(a => /^[A-Za-z0-9,\-./:@_]*$/.test(a) ? a : `'${a.replaceAll("'", "\\'")}'`)].join(' ');
/* Whether operation HEAD changed the working-copy commit WAS into NOW and nothing else, as jj shows it: one commit
   rewritten, and one workspace's working copy with it. No bookmark, tag, git ref or other commit; anything Edwin
   does not read as that is not. */
async function onlyWorkingCopy(r: VcRepo, head: string, was: string, now: string) {
  const x = await Vc.run(r, ['op', 'show', head, '--no-graph', '-T', '""', ...snapshot(head)], { timeout: READ.timeout, maxBytes: 16384 });
  if (cut(x) || x.code !== 0 || x.error) return false;
  const l = x.out.split('\n'), to = /^\+ [k-z]+ ([0-9a-f]{8,}) /.exec(l[2] ?? ''), from = /^- [k-z]+(?:\/\d+)? ([0-9a-f]{8,}) /.exec(l[3] ?? '');
  return l.length === 9 && l[0] === '' && l[1] === 'Changed commits:' && l[4] === '' && /^Changed working copy .+@:$/.test(l[5]) &&
    l[6] === l[2] && l[7] === l[3] && l[8] === '' && !!to && !!from && now.startsWith(to[1]) && was.startsWith(from[1]);
}
/* Whether operation HEAD is the save the host made at the save question, of FILES, as jj saw it: one snapshot of
   the working copy made on operation AT, by the read whose command line was ARGS exactly (jj records it), that
   changed the working-copy commit alone, and in it those files alone. */
async function savedSnapshot(r: VcRepo, at: string, head: string, args: string, files: string[]) {
  const x = await Vc.run(r, ['op', 'show', head, '--no-op-diff', '--no-graph', '-T', record(['id', 'snapshot', 'parents.map(|p| p.id())', 'attributes']), ...snapshot(head)], READ);
  if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false) failed(x, 'jj op show');
  const ls = x.out.split('\n').filter(l => l), f = ls.length === 1 ? fieldsOf(ls[0], 'sbls') : null;
  if (!f || f[0] !== head || f[1] !== true || (f[2] as string[]).length !== 1 || (f[2] as string[])[0] !== at || f[3] !== args) return false;
  const [was, now] = await Promise.all([workingCopyAt(r, at), workingCopyAt(r, head)]);
  if (!await onlyWorkingCopy(r, head, was, now)) return false;
  const d = await Vc.run(r, ['diff', '--from', revOf(was), '--to', revOf(now), '-T', record(['source.path()', 'target.path()']), ...snapshot(head)], READ);
  if (d.code !== 0 || d.truncated || d.error || d.timedOut || d.stdoutComplete === false) failed(d, 'jj diff');
  const under = r.root === '/' ? '/' : r.root + '/', saved = new Set(files.map(p => p.slice(under.length)));
  return d.out.split('\n').every(l => !l || !!(fieldsOf(l, 'ss') as string[] | null)?.every(p => saved.has(p)));
}
function writeKind(verb: string, operands: readonly VcWriteKind[], save: boolean, plan: JjPlanner,
  { rest, asks = false, more, takes = 0, remote = false }: { rest?: VcWriteKind; asks?: boolean; more?(r: VcRepo, op: string, view: VcWriteView): VcWriteOperand[]; takes?: number; remote?: boolean } = {}): VcWriteOp {
  return {
    backend: 'jj', operands, rest, outward: remote,
    async prepare(r, given, options, view) {
      /* one remote command at a time in a workspace, refused before it reads anything */
      const running = remote && Vc.busy.get(r.root);
      if (running) signal('user-error', `${running} still runs in ${shown(r.root)}: see *vc-process*`);
      const op = view.op;
      if (!op || !/^[0-9a-f]{128}$/.test(op)) return signal('user-error', 'Not a jj log or change buffer') as never;
      /* the only options a kind takes are bookmark (and remote) names, TAKES of them, each checked here */
      if (options.length !== takes || options.some(x => typeof x !== 'string'))
        signal('user-error', takes ? `jj ${verb} takes ${takes} name${takes === 1 ? '' : 's'}` : `jj ${verb} takes no options`);
      const names = (options as string[]).map(bookmarkName), all = [...given, ...more?.(r, op, view) ?? []];
      /* a question is never asked about a listing jj has moved on from */
      if (asks) await requireOp(r, op);
      let p = await plan(r, op, all, names), at = p.op ?? op, wrote = false;
      return {
        class: p.class ?? (p.question ? 'destructive' : 'plain'), question: p.question, remote,
        name: p.name ?? `jj ${verb}`, save: save ? `jj ${verb}` : undefined, refresh: () => rereadRoot(r.root), message: p.message,
        /* The save just made is jj's snapshot, made by this read, of exactly the saved files on the pinned operation
           (a snapshot another jj made first is not): the plan, made again
           there with every change it names still visible (a change the save rewrote is not) and the same question,
           is pinned to it. Otherwise the witness finds the plan stale. */
        async saved(files) {
          let argv: readonly string[] | undefined;
          const head = await currentOp(r, true, `edwin-save-${crypto.randomUUID()}`, a => { argv = a; });
          if (head === at || !argv || !await savedSnapshot(r, at, head, jjArgs(argv), files)) return;
          const changes = all.filter(x => x.kind === 'change').map(x => x.value);
          if (changes.length) {
            const x = await Vc.run(r, ['log', '--no-graph', '--limit', '1', '-r', `(${changes.join('|')}) ~ ::visible_heads()`, '-T', 'commit_id', ...snapshot(head)], READ);
            if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false || x.out.trim()) return;
          }
          let q: JjPlan;
          try { q = await plan(r, head, all, names); } catch (e) { return; }
          if (q.question === p.question && !q.message === !p.message) { p = q; at = head; }
        },
        /* After the write itself, its operation is the approved state: the checkout update runs on it. */
        /* A remote kind's stale is the host's own outcome, its text said as it is. */
        witness: async () => {
          /* the plan read again first, then the operation (with a snapshot) last, as close to the spawn as can be */
          if (!wrote) try { await p.check?.(); await requireOp(r, at, true, p.stale); } catch (e) {
            if (remote && e instanceof L.SchemeError && e.kind === 'stale-view-stream') throw new L.SchemeError('vc-write-stale', e.irritants.map(String).join(', '), []);
            throw e;
          }
          return true;
        },
        async run(child, message) {
          const x = await child(pinnedArgs(at, p.args(message)), p.stdin ? { ...OP, input: message } : remote ? REMOTE : OP);
          if (cut(x)) return x;
          if (x.code !== 0 || x.error) return p.failed?.(x) ?? { kind: 'failed', text: `jj ${verb} failed (${x.error || `exit ${x.code}`})${jjError(x)} (see *vc-process*)` };
          wrote = true;
          /* The write is done: whatever ends the checkout update, the outcome says so. */
          const stale = (kind: 'failed' | 'unknown', why: string): VcWriteOutcome =>
            ({ kind, text: `jj ${verb} completed, but the checkout ${kind === 'failed' ? 'was not updated' : 'update did not finish'}${why}; inspect jj status` });
          let wc: EdProcResult;
          /* (after a remote child that ended by itself: run though a cancel came after that end) */
          try { wc = await child(['workspace', 'update-stale', atOp('@')], remote ? { ...OP, recover: true } : OP); }
          catch (e) { return stale('failed', ': ' + shown(String(Ed.errorText(e))).slice(0, 200)); }
          if (cut(wc)) return stale('unknown', wc.timedOut ? ' (it took too long)' : wc.signal ? ` (killed by ${shown(wc.signal)})` : ' (its output was cut)');
          if (wc.code !== 0 || wc.error) return stale('failed', jjError(wc));
          if (p.done) return p.done(x);
          const said = (x.err.trim() ? x.err : wc.err.startsWith('Working copy') ? wc.err : '').split('\n').find(l => l.trim());
          return { kind: 'done', text: said ? shown(said.trim()) : '' };
        },
      };
    },
  };
}
const plainKind = (verb: 'new' | 'edit' | 'redo') => writeKind(verb, verb === 'redo' ? [] : ['change'], verb !== 'redo',
  async (_r, _op, [change]) => ({ args: () => change ? [verb, '-r', change.value] : [verb] }));

/* The change REV as it was at the pinned operation OP (read), refused when jj would not let DOING rewrite it or it
   is divergent (the commit id would pick one side of it, and a question could not say which). */
async function read(r: VcRepo, op: string, rev: string): Promise<JjInfo> {
  const i = await readInfo(r, rev, op);
  if (revOf(i.commit) !== rev) return unreadable('jj log');
  return i;
}
function rewriting(i: JjInfo, doing: string) {
  mutable(i, doing);
  if (i.divergent) signal('user-error', `${named(i)} is divergent: Edwin does not ${doing} one side of it; use a terminal`);
  return i;
}
const rewritable = async (r: VcRepo, op: string, rev: string, doing: string) => rewriting(await read(r, op, rev), doing);
/* Host text in a question: one line, its control, format (bidi, zero-width) and separator characters escaped, cut
   at 120 characters on whole code points. */
const escapedUnits = (s: string) => Array.from(s, c => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(c) ? `\\u{${c.codePointAt(0)!.toString(16)}}` : c);
function asked(s: string) {
  let out = '';
  for (const u of escapedUnits(s.split('\n')[0])) { if (out.length + u.length > 120) return out + '…'; out += u; }
  return out;
}
/* Text from jj named whole in a question (a remote's name, a line of what a push does): each control, format and
   separator character escaped as asked escapes it, nothing cut, so two different texts never read the same. */
const whole = (s: string) => escapedUnits(s).join('');
/* A change as a question names it: its shortest id and its subject. */
const askedChange = (i: JjInfo) => `${i.short} ${asked(i.description) || '(no description set)'}`;
/* A message written in the host's `*jj-KIND: NAME*`, from TEXT, the comment lines HEAD under it. A message jj did
   not take is kept, by workspace root, kind and change id: the next plan of that kind on that change starts from
   it, until its buffer opens. The last KEPT are kept, the oldest let go. ARG: it is given as one argument, so it
   has no NUL and fits the system's limit on one (128 KiB with the switch). */
const kept = new Map<string, string>(), KEPT = 16, ARG = 128 * 1024 - 64;
function jjMessage(r: VcRepo, kind: string, i: JjInfo, text: string, head: string[], arg = false): VcWriteMessage {
  const key = r.root + '\0' + kind + '\0' + i.change;
  return {
    name: `*jj-${kind}: ${r.root.slice(r.root.lastIndexOf('/') + 1) || '/'}*`,
    text: (kept.get(key) ?? text) + '\n' + head.map(l => 'JJ: ' + l).join('\n') + '\n', comment: 'JJ:',
    keep: msg => {
      kept.delete(key);
      if (msg === null) return;
      kept.set(key, msg);
      if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
    },
    check: arg ? msg => {
      if (msg.includes('\0')) signal('user-error', `jj ${kind} takes no NUL character in the description: remove it, then finish`);
      if (new TextEncoder().encode(msg).length > ARG) signal('user-error', `The description is too long for jj ${kind} (at most 128 KiB): shorten it, then finish`);
    } : undefined,
  };
}
/* c: the change's description, written in the buffer, given to jj describe --stdin. */
const describeKind = writeKind('describe', ['change'], false, async (r, op, [change]) => {
  const i = await rewritable(r, op, change.value, 'describe');
  return { args: () => ['describe', '-r', change.value, '--stdin'], stdin: true, message: jjMessage(r, 'describe', i, asText(i.description), [
    `Describing ${i.short} in ${shown(r.root)}.`,
    'C-c C-c describes, C-c C-k aborts. Lines starting with JJ: are left out.',
  ]) };
});
/* s: squash the change into its parent, refused when the parent is immutable. When both have a description (jj's
   rule: not the empty string, so one of only whitespace counts) jj would ask for the one the result gets in an
   editor: it is written in the buffer instead, from the parent's and then the change's, and given as one
   --message= argument (never a separate one, which jj could take as a switch). */
const squashKind = writeKind('squash', ['change'], true, async (r, op, [change]) => {
  const i = await rewritable(r, op, change.value, 'squash'), rev = change.value;
  if (i.parents.length !== 1) signal('user-error', `${named(i)} is a merge: squash it from a terminal, naming the parent with --into`);
  if (i.parentsImmutable[0]) signal('user-error', `The parent of ${named(i)} is immutable: jj does not squash into it`);
  const into = i.parents[0];
  if (into === '' || i.description === '') return { args: () => ['squash', '-r', rev] };
  return { args: msg => ['squash', '-r', rev, '--message=' + msg], message: jjMessage(r, 'squash', i, asText(into) + '\n' + asText(i.description), [
    `Squashing ${i.short} into its parent in ${shown(r.root)}: the description of what it makes, the parent's above and ${i.short}'s below.`,
    'C-c C-c squashes, C-c C-k aborts. Lines starting with JJ: are left out.',
  ], true) };
});
/* S: split files the change view issued off the change it shows, into a change of their own before what is left:
   jj split -r REV --message=TEXT -- FILESETS, the files checked against what the change changed at the pinned
   operation, its description written first in the buffer. A rename takes the name it came from with it. */
const splitKind = writeKind('split', ['change'], true, async (r, op, [change, ...picked]) => {
  const i = await rewritable(r, op, change.value, 'split');
  const files = await filesOf(r, change.value, op), paths = [...new Set(picked.map(f => f.value))], sets: string[] = [];
  for (const p of paths) {
    const f = files.find(x => x.path === p);
    if (!f) return signal('user-error', `${Vc.pathLabel(p)} is not changed in ${named(i)} now: g r, then pick again`) as never;
    sets.push(fileset(f.path));
    if (f.source !== f.path) sets.push(fileset(f.source));
  }
  if (paths.length === files.length) signal('user-error', `Every file of ${named(i)} is picked: nothing would be left`);
  return { args: msg => ['split', '-r', change.value, '--message=' + msg, '--', ...sets], message: jjMessage(r, 'split', i, asText(i.description), [
    `Splitting ${paths.map(Vc.pathLabel).join(', ')} off ${i.short} in ${shown(r.root)}: the description of the change that takes them; the rest keeps ${i.short}'s.`,
    'C-c C-c splits, C-c C-k aborts. Lines starting with JJ: are left out.',
  ], true) };
}, { rest: 'file' });
/* x: abandon the change, after its question. */
const abandonKind = writeKind('abandon', ['change'], true, async (r, op, [change]) => {
  const i = await rewritable(r, op, change.value, 'abandon');
  return { args: () => ['abandon', '-r', change.value], question: `Abandon ${askedChange(i)}?` };
}, { asks: true });
/* r on a change other than the marked source: rebase the source and its descendants onto it, after the question,
   jj rebase --source SRC --onto DEST. The source is the mark the view's r took (%jj-rebase-mark), given to the plan
   made next in that view (MORE), at the operation the destination's listing shows: marked at another, the plan is
   stale; in another view or listing, refused. A destination that is the source or one of its descendants is
   refused. */
const rebaseKind = writeKind('rebase', ['change'], true, async (r, op, [onto, src]) => {
  if (src.value === onto.value) signal('user-error', 'No rebase: the destination is the source');
  const from = await rewritable(r, op, src.value, 'rebase'), to = await read(r, op, onto.value);
  if (to.divergent) signal('user-error', `${named(to)} is divergent: Edwin does not rebase onto one side of it; use a terminal`);
  const x = await Vc.run(r, ['log', '--no-graph', '--limit', '1', '-r', `${onto.value} & ${src.value}::`, '-T', 'commit_id', ...snapshot(op)], READ);
  if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false) failed(x, 'jj log');
  if (x.out.trim()) signal('user-error', `${named(to)} descends from ${named(from)}: jj does not rebase a change onto its own descendant`);
  return { args: () => ['rebase', '--source', src.value, '--onto', onto.value],
    question: `Rebase ${askedChange(from)} and its descendants onto ${askedChange(to)}?` };
}, { asks: true, more(r, op, view) {
  const src = taken.get(r.root);
  taken.delete(r.root);
  if (!src || src.buffer !== viewBuffers.get(view) || !src.listing()) return signal('user-error', 'No rebase source is marked: r on a change marks it') as never;
  if (src.op !== op) signal('stale-view-stream', 'The jj operation changed; mark the source again');
  return [{ kind: 'change', value: src.rev, label: '' }];
} });
/* u: undo jj's last operation, after a question naming it. The head is read without a snapshot of the working
   copy (a plan reads, never writes); the write is pinned to it, so files written since (the witness's snapshot
   records them) or an operation made after it leave the plan stale, and u again then names that snapshot. When the
   head is a snapshot, the question says that undoing it puts those files back as they were; after an undo, it names
   the operation before, the one jj undo goes back over; after a redo, the operation redone. */
const undoKind = writeKind('undo', [], false, async r => {
  const { head, op, how } = await undoTarget(r), what = asked(op.description);
  return { op: head, args: () => ['undo'], stale: 'The jj operation changed, or files were written, since the question; refresh with g r, then u again',
    question: how === 'redo' ? `Undo jj's redo of ${what}?`
    : op.description === 'snapshot working copy'
    ? `Undo jj's snapshot of the working copy (the files written since jj last looked go back as they were)?`
    : how === 'again' ? `Undo jj's operation before that too, ${what}?` : `Undo jj's last operation, ${what}?` };
}, { asks: true });
Object.assign(Ed.vcWriteOps ??= Object.create(null), { 'jj-new': plainKind('new'), 'jj-edit': plainKind('edit'), 'jj-redo': plainKind('redo'),
  'jj-describe': describeKind, 'jj-squash': squashKind, 'jj-split': splitKind, 'jj-abandon': abandonKind, 'jj-rebase': rebaseKind, 'jj-undo': undoKind });
Ed.blockingEditorPrimitive('%jj-rebase-mark', '',
  'r in a jj log or change view, on the change at point: with no rebase source marked in its workspace, mark it (refused when jj would not rebase it) and return how it is named; on the marked change, unmark it and return #f; on another, unmark it and return #t: the source is then taken by the jj-rebase plan made next, refused unless made in this view in this listing.',
  async args => {
    if (args.length) return signal('wrong-number-of-arguments', '%jj-rebase-mark', args.length);
    const pin = target(), { r, rev, op } = pin, src = sources.get(r.root);
    if (!src) {
      const i = rewriting(await pin.info(), 'rebase');
      sources.set(r.root, { rev, op });
      markLog(r);
      return named(i);
    }
    sources.delete(r.root);
    markLog(r);
    if (src.rev === rev) return false;
    const b = cur(), view = Ed.vcWriteViews.jj!(b);
    if (!view) return signal('user-error', 'Not a jj log or change buffer') as never;
    taken.set(r.root, { ...src, buffer: b, listing: view.listing });
    return true;
  });
Ed.blockingEditorPrimitive('%jj-refresh-views', 'VIEW',
  'Read again every jj log and change view of the workspace VIEW showed when the write interface last read it (a target taken or a write planned in it), even if VIEW was killed since; #f when the write interface never read VIEW.',
  async ([b]) => {
    const was = b instanceof Ed.Buffer ? planned.get(b) : undefined;
    if (!was) return false;
    await rereadRoot(was.root);
    return true;
  });

/* ---------- bookmarks ---------- */
/* NAME (a bookmark's or a remote's) as a jj string literal, `\` and `"` escaped, so that jj takes it as that name
   alone: not a switch, not a glob, not a revset. A name with a control character or U+FFFD (read lossily: not
   UTF-8) is never given to jj. */
function quoted(name: string): string {
  if (!name) signal('user-error', 'No name given');
  if (/[\u0000-\u001f\u007f�]/.test(name)) signal('user-error', `${shown(name)}: Edwin does not give this name to jj; use a terminal`);
  return `"${name.replace(/[\\"]/g, '\\$&')}"`;
}
/* A bookmark as jj's bookmark list gives it: local (remote ''), or a remote's (`NAME@REMOTE`), whether it is
   there (a deleted local bookmark whose remote one is tracked is listed, not present), tracked, conflicted, and
   the commit it points to ('' when conflicted or deleted). The `git` remote (jj's view of the git repository's own
   branches) is left out. (jj 0.45.1's json() of the target's `if` fails on a deleted one; its stringify() does
   not.) */
interface JjBookmark { name: string; remote: string; present: boolean; tracked: boolean; conflict: boolean; commit: string }
const BOOKMARK_TEMPLATE = record(['name', 'if(remote, remote, "")', 'present', 'tracked', 'conflict', 'stringify(if(normal_target, normal_target.commit_id(), ""))']);
async function readBookmarks(r: VcRepo, op: string): Promise<JjBookmark[]> {
  const x = await Vc.run(r, ['bookmark', 'list', '--all-remotes', '-T', BOOKMARK_TEMPLATE, ...snapshot(op)], READ);
  if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false) failed(x, 'jj bookmark list');
  return x.out.split('\n').filter(l => l).map(l => {
    const f = fieldsOf(l, 'ssbbbs');
    if (!f || f[5] !== '' && !COMMIT.test(f[5] as string)) return unreadable('jj bookmark list');
    const [name, remote, present, tracked, conflict, commit] = f as [string, string, boolean, boolean, boolean, string];
    return { name, remote, present, tracked, conflict, commit };
  }).filter(b => b.remote !== 'git');
}
const remoteName = (b: JjBookmark) => `${b.name}@${b.remote}`;
/* A name read at PROMPT, completed from CANDS, DEF first and what RET gives on an empty input; with REQUIRE, one
   of CANDS. */
async function askName(prompt: string, cands: string[], def?: string, require = false): Promise<string> {
  const list = def === undefined ? cands : [def, ...cands.filter(c => c !== def)];
  const p = def === undefined ? `${prompt}: ` : `${prompt} (${shown(def)}): `;
  const name = (await Ed.readMini(p, '', list.length ? () => list : null, { def, require, kind: 'jj-bookmark', keepOrder: true, noIndex: true })).trim();
  if (!name) signal('user-error', 'No bookmark given');
  if (require && !cands.includes(name)) signal('user-error', `Not one of these: ${shown(name)}`);
  return name;
}
/* The change at point, read, with the bookmarks: those of jj's list, and those on the change. */
async function atPoint() {
  const pin = target();
  const [i, all] = await Promise.all([pin.info(), readBookmarks(pin.r, pin.op)]);
  pin.check();
  return { ...pin, i, all, here: all.filter(b => b.commit === i.commit) };
}
const locals = (bs: JjBookmark[]) => bs.filter(b => !b.remote && b.present).map(b => b.name);

/* A name the person typed, given back by Scheme as an option: one Edwin gives jj (quoted, or exact: where jj would
   take a pattern) only when it is not empty, has no space at either end, does not start with - (a switch to jj, and
   to git on push), fits in 255 bytes, and, as every option, has no control character or U+FFFD. */
function bookmarkName(x: string): string {
  if (!x || x.trim() !== x || x.startsWith('-') || new TextEncoder().encode(x).length > 255)
    signal('user-error', `${asked(x) || '""'}: Edwin does not give this name to jj; use a terminal`);
  return x;
}
const notListed = (what: string) => signal('user-error', `${what} is not in this listing; nothing done`) as never;
/* b c, b s, b r, b d, b f, b t and b u: the bookmark kinds. Each takes the names the person typed (%jj-bookmark-read)
   as options, checked against the bookmarks jj lists at the view's operation, and runs jj bookmark pinned to it, as
   the other kinds do. create and set act on a change target. set is plain when it moves the bookmark forward (or
   makes it), else destructive, with --allow-backwards; delete and forget always ask, naming what the bookmark
   points to. A name goes to jj quoted (create, set, rename, NAME@REMOTE), or exact: (delete and forget, which
   take a pattern), never as a pattern. A question names the bookmark whole: a name has no control or format
   character (as every option), and at most 255 bytes fits the question's 512 characters with the change's id
   (up to 64) and cut subject (121). */
const bookmarkKinds: Record<string, VcWriteOp> = {
  'jj-bookmark-create': writeKind('bookmark create', ['change'], false, async (_r, _op, [change], [name]) =>
    ({ args: () => ['bookmark', 'create', '-r', change.value, '--', quoted(name)] }), { takes: 1 }),
  'jj-bookmark-set': writeKind('bookmark set', ['change'], false, async (r, op, [change], [name]) => {
    const [i, all] = await Promise.all([read(r, op, change.value), readBookmarks(r, op)]);
    const b = all.find(x => !x.remote && x.present && x.name === name);
    let forward = !b || !b.conflict && b.commit === i.commit;
    if (b && !b.conflict && !forward) {
      const x = await Vc.run(r, ['log', '--no-graph', '--limit', '1', '-r', `${revOf(b.commit)} & ::${change.value}`, '-T', 'commit_id', ...snapshot(op)], READ);
      if (x.code !== 0 || x.truncated || x.error || x.timedOut || x.stdoutComplete === false) failed(x, 'jj log');
      forward = !!x.out.trim();
    }
    return { args: () => ['bookmark', 'set', '-r', change.value, ...forward ? [] : ['--allow-backwards'], '--', quoted(name)],
      question: forward ? undefined : `Move bookmark ${name} backwards or sideways to ${askedChange(i)}?` };
  }, { takes: 1, asks: true }),
  'jj-bookmark-rename': writeKind('bookmark rename', [], false, async (r, op, _, [old, name]) => {
    if (!locals(await readBookmarks(r, op)).includes(old)) notListed(`The local bookmark ${asked(old)}`);
    return { args: () => ['bookmark', 'rename', '--', quoted(old), quoted(name)] };
  }, { takes: 2 }),
  ...Object.fromEntries([false, true].map(forget => [forget ? 'jj-bookmark-forget' : 'jj-bookmark-delete',
    writeKind(forget ? 'bookmark forget' : 'bookmark delete', [], false, async (r, op, _, [name]) => {
      const b = (await readBookmarks(r, op)).find(x => !x.remote && x.name === name && (forget || x.present));
      if (!b) return notListed(`The local bookmark ${asked(name)}`);
      const at = b.conflict ? 'conflicted' : !b.present ? 'deleted here' : `on ${askedChange(await read(r, op, revOf(b.commit)))}`;
      return { args: () => ['bookmark', forget ? 'forget' : 'delete', '--', 'exact:' + quoted(name)],
        question: forget ? `Forget bookmark ${name}, ${at} (${b.present ? 'any remote copies stay, untracked' : 'p d then no longer deletes it on its remotes'})?`
          : `Delete bookmark ${name}, ${at} (p d then deletes it on its remotes)?` };
    }, { takes: 1, asks: true })])),
  ...Object.fromEntries([true, false].map(track => [track ? 'jj-bookmark-track' : 'jj-bookmark-untrack',
    writeKind(track ? 'bookmark track' : 'bookmark untrack', [], false, async (r, op, _, [name, remote]) => {
      if (!(await readBookmarks(r, op)).some(b => b.remote === remote && b.name === name && b.tracked !== track))
        notListed(`The ${track ? 'untracked' : 'tracked'} remote bookmark ${asked(name)}@${asked(remote)}`);
      return { args: () => ['bookmark', track ? 'track' : 'untrack', '--', `${quoted(name)}@${quoted(remote)}`] };
    }, { takes: 2 })])),
};
Object.assign(Ed.vcWriteOps, bookmarkKinds);
const readName = async (prompt: string) => (await Ed.readMini(prompt, '', null, { kind: 'jj-bookmark-name' })).trim();
Ed.blockingEditorPrimitive('%jj-bookmark-read', 'WHICH',
  'In a jj log or change view, read in the minibuffer what the bookmark write WHICH (create, set, rename, delete, forget, track or untrack) is to act on, with the host\'s prompts and completion from the bookmarks of the view\'s listing, the change at point\'s first: a list of the names (for rename, the old and the new; for track and untrack, the bookmark and its remote), the options of the jj-bookmark-WHICH plan, which checks them again. Refused while a jj fetch or push runs in the workspace.',
  async args => {
    if (args.length !== 1) return signal('wrong-number-of-arguments', '%jj-bookmark-read', args.length);
    const which = args[0] instanceof L.Sym ? args[0].name : '';
    const pin = await atPoint(), { r, i, all, here } = pin, running = Vc.busy.get(r.root);
    if (running) signal('user-error', `${running} still runs in this repository; nothing done`);
    switch (which) {
      case 'create': return L.list(await readName(`Create bookmark at ${named(i)}: `));
      case 'set': return L.list(await askName(`Set bookmark to ${named(i)}`, locals(all).filter(n => !here.some(b => !b.remote && b.name === n))));
      case 'rename': {
        const old = await askName('Rename bookmark', locals(all), locals(here)[0], true);
        return L.list(old, await readName(`Rename ${shown(old)} to: `));
      }
      case 'delete': case 'forget': {
        const forget = which === 'forget', cands = forget ? [...new Set(all.filter(b => !b.remote).map(b => b.name))] : locals(all);
        return L.list(await askName(forget ? 'Forget bookmark' : 'Delete bookmark', cands, locals(here)[0], true));
      }
      case 'track': case 'untrack': {
        const track = which === 'track', of = (bs: JjBookmark[]) => bs.filter(b => b.remote && b.tracked !== track), cands = of(all).map(remoteName);
        if (!cands.length) signal('user-error', track ? 'No remote bookmark is untracked: f f fetches them' : 'No remote bookmark is tracked');
        const pick = await askName(track ? 'Track remote bookmark' : 'Untrack remote bookmark', cands, of(here).map(remoteName)[0], true);
        const b = of(all).find(x => remoteName(x) === pick)!;
        return L.list(b.name, b.remote);
      }
      default: return signal('user-error', 'WHICH is create, set, rename, delete, forget, track or untrack') as never;
    }
  });

/* ---------- fetch and push ---------- */
/* f f, f a, p p, p c and p d: the remote kinds. Each is planned at the jj view's operation and runs pinned to it,
   followed by jj's stale-workspace recovery, in the background: vc-write-commit! returns pending once it starts,
   and the host says how it went. Fetch
   and a push that only adds bookmarks or moves them forward are outward: unasked on the device key that started the
   command, else after a fresh y. A push that moves one sideways or backward, deletes one or does anything else jj's
   dry run says is destructive and outward: always asked. The witness is the operation with a snapshot, and the
   remotes (fetch) or the dry run's plan (push) as they were at the plan. Nothing but the change target comes from
   Scheme: the bookmarks pushed are those on the change at the pinned operation, the remote is the one jj names. */

/* The lines of jj's report X: its changes (`bookmark: main@origin [new] untracked`, `bookmark: main [move forward
   from A to B]`) and its warnings. */
function report(x: EdProcResult): { changes: string[]; warnings: string[] } {
  const ls = x.err.split('\n').map(l => l.trim()).filter(l => l);
  return {
    changes: ls.filter(l => /^(bookmark|tag): /.test(l)).map(l => shown(l.replace(/\s+/g, ' '))),
    warnings: ls.filter(l => l.startsWith('Warning: ') && !/working-copy commit became immutable/.test(l)).map(l => shown(l.slice(9))),
  };
}
/* The diagnostics, each a whole line, that say credentials were wanted, as jj 0.45.1 shows them: git's own for HTTP
   (no prompt allowed, or the ones given refused) and ssh's (its stderr, which jj relays as `git:` lines). A
   server's words (`fatal: remote error: …`, `remote: …`) are not among them. */
const CREDENTIALS = /^(fatal: could not read (Username|Password) for '[^'\n]*': terminal prompts disabled|fatal: Authentication failed for '[^'\n]*'|git: [^\s:@]+@[^\s:]+: Permission denied \([^)\n]*\)\.|git: Permission denied \([^)\n]*\)\.|git: Host key verification failed\.)$/m;
/* jj's failure X of WHAT, told from jj's own lines alone (what the remote says, its `remote:` lines, decides
   nothing): unreached when it wanted credentials (where they come from said), rejected when jj says the remote
   refused updates or its lease did, else failed. The remote's lines follow, for the outcome's bound to mark and cut. */
function remoteFailure(x: EdProcResult, what: string): VcWriteOutcome {
  if (x.error) return { kind: 'failed', text: `${what} failed (${x.error}) (see *vc-process*)` };
  const lines = x.err.split('\n').map(l => l.replace(/[\s\r]+$/, '')), remote = lines.filter(l => l.startsWith('remote:')), own = lines.filter(l => !l.startsWith('remote:')).join('\n');
  const said = `${what} failed (exit ${x.code})${jjError({ ...x, err: own })}`, theirs = remote.length ? '\n' + remote.join('\n') : '';
  if (CREDENTIALS.test(own)) return { kind: 'unreached', text: `${said}; jj asks no credentials here: they come from your credential helper or ssh agent (see *vc-process*)${theirs}` };
  if (/^Warning: The remote rejected the following updates:$|unexpectedly moved on the remote/m.test(own))
    return { kind: 'rejected', text: `${said} (see *vc-process*)${theirs}` };
  return { kind: 'failed', text: `${said} (see *vc-process*)${theirs}` };
}
/* jj's report X of an operation WHAT, when it did nothing: its warnings (`Refusing to create new remote bookmark
   …`), or that nothing changed. */
const nothingDone = (x: EdProcResult, what: string) => { const w = report(x).warnings; return `${what}: ${w.length ? w.join('; ') : 'nothing changed'}`; };

/* jj's remotes as it lists them, kept whole for comparison only (URLs can contain credentials), and their names:
   each line a name (quoted by jj when it is not a plain symbol), a space and the URL; any other line is refused. */
async function remoteList(r: VcRepo, op: string): Promise<string> {
  const x = await Vc.run(r, ['git', 'remote', 'list', ...snapshot(op)], { ...OP, lossy: false });
  if (x.code !== 0 || x.error || x.timedOut || x.truncated || x.stdoutComplete === false) failed(x, 'jj git remote list');
  return x.out;
}
/* Each remote in jj's LIST: its name as jj gives it and as a question shows it; NAME is undefined when jj quoted it
   (not a plain symbol), which Edwin then does not pass back to jj. */
const remotes = (list: string) => list.split('\n').filter(l => l).map(l => {
  const m = /^("(?:[^"\\]|\\.)*"|[^\s"]+) \S/.exec(l);
  return m ? { name: m[1].startsWith('"') ? undefined : m[1], shown: whole(m[1]) } : unreadable('jj git remote list');
});
const FETCH_STALE = 'The jj fetch remotes changed; nothing fetched. Review them again';
const PUSH_STALE = 'The jj push plan changed; nothing pushed. Review it again';
/* The remotes f f fetches from at operation OP, as jj 0.45 chooses them: those git.fetch names, else the only remote,
   else origin. git.fetch's entries are patterns to jj; one that is not a plain name of a remote listed here (a glob,
   a pattern kind, a name jj quotes) is refused, not guessed at. The signature (the remotes with their URLs and the
   setting) is compared before the fetch. */
/* The remotes jj 0.45 chooses for a fetch or push (VERB) at operation OP, from LIST: the setting KEY (git.fetch: a
   name or a list of them; git.push: a name), else the only remote, else origin. The setting is read with the
   configuration that run has (the user's, not the isolated one of Edwin's other reads). git.fetch's entries are
   patterns to jj: a name that is not plainly a listed remote's (a glob, a pattern kind, a name jj quotes) is refused,
   not guessed at. Also the setting as read, for the plan's signature. */
async function chosenRemotes(r: VcRepo, list: string, key: 'git.fetch' | 'git.push') {
  const listed = remotes(list), verb = key === 'git.fetch' ? 'fetch' : 'push';
  const x = await Vc.run(r, ['config', 'list', key, '-T', 'json(value) ++ "\\n"', '--ignore-working-copy'], { ...READ, lossy: false });
  if (x.code !== 0 || x.error || x.timedOut || x.truncated || x.stdoutComplete === false) failed(x, `jj config list ${key}`);
  let set: unknown;
  try { set = x.out.trim() ? JSON.parse(x.out) : undefined; } catch { return unreadable(`jj config list ${key}`); }
  if (set !== undefined && !(typeof set === 'string' || key === 'git.fetch' && Array.isArray(set) && set.every(n => typeof n === 'string')))
    return unreadable(`jj config list ${key}`);
  if (!listed.length) signal('user-error', `No remote to ${verb} ${verb === 'fetch' ? 'from' : 'to'}: jj git remote add names one`);
  const plain = listed.flatMap(x => x.name === undefined ? [] : [x.name]);
  const names = set !== undefined ? [set].flat() as string[] : listed.length === 1 ? [listed[0].name ?? ''] : ['origin'];
  if (!names.length) signal('user-error', `${key} names no remote: Edwin ${verb}es ${verb === 'fetch' ? 'from' : 'to'} the ones it names${verb === 'fetch' ? ', or use f a' : ''}`);
  for (const n of names)
    if (!plain.includes(n) || /[*?[\]{}\\:]/.test(n))
      signal('user-error', `Edwin cannot tell which remote${verb === 'fetch' ? 's' : ''} jj would ${verb} ${verb === 'fetch' ? 'from' : 'to'} (${set !== undefined ? `${key}: ${whole(JSON.stringify(set))}` : 'no origin among several'}): name ${verb === 'fetch' ? 'them' : 'it'} in ${key} exactly${verb === 'fetch' ? ', or use f a' : ''}`);
  return { names, setting: x.out };
}
/* The remotes f f fetches from at operation OP (f a: every remote), their names as the question shows them, and the
   signature (the remotes with their URLs and the setting) compared before the fetch. */
async function fetchPlan(r: VcRepo, op: string, all: boolean) {
  const list = await remoteList(r, op);
  if (all) {
    /* every remote listed, each passed by its name, so that one added after the last check is not fetched from */
    const listed = remotes(list);
    if (!listed.length) signal('user-error', 'No remote to fetch from: jj git remote add names one');
    if (listed.some(x => x.name === undefined || /[*?[\]{}\\:]/.test(x.name)))
      signal('user-error', 'Edwin cannot name every remote to jj exactly (a remote whose name jj quotes): f f fetches from those git.fetch names');
    return { names: listed.map(x => x.name!), shown: listed.map(x => x.shown), signature: list };
  }
  const { names, setting } = await chosenRemotes(r, list, 'git.fetch');
  return { names, shown: names.map(whole), signature: JSON.stringify([list, setting]) };
}
/* f f and f a: jj git fetch from the remotes jj's configuration chooses, or from every remote listed, each passed to
   it by its exact name, the question naming them. */
const fetchKind = (all: boolean) => writeKind('git fetch', [], false, async (r, op) => {
  const plan = await fetchPlan(r, op, all), names = plan.shown.join(', ');
  return {
    args: () => ['git', 'fetch', ...plan.names.map(n => '--remote=exact:' + quoted(n))], class: 'outward',
    name: all ? 'Fetching from every remote' : 'Fetching',
    question: all ? `Fetch from every remote${names ? ` (${names})` : ''}?` : `Fetch from ${names}?`,
    async check() { if ((await fetchPlan(r, op, all)).signature !== plan.signature) signal('stale-view-stream', FETCH_STALE); },
    failed: x => remoteFailure(x, 'jj git fetch'),
    done: x => {
      const { changes, warnings } = report(x);
      return { kind: 'done', text: `${all ? 'Fetched from every remote' : 'Fetched'}: ${changes.length ? changes.join('; ') : 'nothing new'}${warnings.length ? ` (${warnings.join('; ')})` : ''}` };
    },
  };
}, { asks: true, remote: true });

/* What jj git push with ARGS would do at operation OP, by its dry run (which contacts no remote): the remote, the
   lines of what it does, and a signature of both with the remotes' URLs, compared before the push. */
async function pushPlan(r: VcRepo, op: string, args: string[]) {
  const dry = await Vc.run(r, ['git', 'push', ...args, '--dry-run', ...snapshot(op)], { ...OP, lossy: false });
  if (dry.code !== 0 || dry.error || dry.timedOut || dry.truncated || dry.stdoutComplete === false)
    signal('process-error', remoteFailure(dry, 'jj git push').text);
  /* Every line must be one jj 0.45 prints, or the plan is refused: before the plan, p c's new bookmark, warnings and
     hints, or that nothing changed; then one remote's plan, each line a bookmark's change, and the dry run's end. */
  const rows = dry.err.split('\n').map(l => l.replace(/\r$/, '')).filter(l => l.trim());
  const head = rows.findIndex(l => PUSH_HEAD.test(l)), before = head < 0 ? rows : rows.slice(0, head), block = head < 0 ? [] : rows.slice(head + 1);
  const nothing = head < 0 && rows.at(-1) === 'Nothing changed.';
  if (before.slice(0, nothing ? -1 : undefined).some(l => !PUSH_BEFORE.test(l)) || head < 0 && !nothing
      || head >= 0 && (block.at(-1) !== 'Dry-run requested, not pushing.' || block.slice(0, -1).some(l => !PUSH_LINE.test(l))))
    return unreadable('jj git push --dry-run');
  const remotes = head < 0 ? [] : [PUSH_HEAD.exec(rows[head])![1]], changes = block.slice(0, -1).map(l => l.trim());
  return { dry, remotes, changes, signature: JSON.stringify([remotes, changes, remotes.length ? await remoteList(r, op) : '']) };
}
const PUSH_HEAD = /^Changes to push to (\S.*):$/, PUSH_BEFORE = /^(Creating bookmark \S.* for revision [a-z]+|Bookmark \S.* already matches \S.*|Warning: .+|Hint: .+)$/;
const PUSH_NAME = String.raw`("(?:[^"\\]|\\.)*"|[^\s"]+)`, PUSH_ID = '[0-9a-f]+';
const PUSH_LINE = new RegExp(`^  bookmark: ${PUSH_NAME} \\[(add to ${PUSH_ID}|move (forward|backward|sideways) from ${PUSH_ID} to ${PUSH_ID}|delete from ${PUSH_ID})\\]$`);
/* A push only adds bookmarks or moves them forward when every line of its dry run says so, as jj 0.45.1 words it;
   sideways, backward and delete are destructive (any other line was refused above). */
const FORWARD = /^bookmark: \S.* \[(add to [0-9a-f]+|move forward from [0-9a-f]+ to [0-9a-f]+)\]$/;
/* The commits the remote REMOTE loses by a push whose dry run says LINES (the destructive ones, bookmarks moved
   sideways or backward or deleted, among them) at operation OP: those reached from an old position a destructive
   line leaves and from no tip the remote has after the push, its new positions (added and moved bookmarks alike)
   and its other bookmarks as last fetched. Commits are named by commit_id(HEX), which no bookmark or tag of that
   name can shadow and which jj refuses when ambiguous. Said as the exact count (one byte a commit, up to the 16 MiB
   a read holds), with and without the first three, id and subject; a read that fails refuses the plan. */
async function dropped(r: VcRepo, op: string, remote: string, lines: string[]) {
  const moves = lines.map(l => PUSH_LINE.exec('  ' + l)!), at = `remote=exact:${quoted(remote)}`, id = (h: string) => `commit_id(${h})`;
  const from = moves.flatMap(m => /^(move (sideways|backward)|delete) from ([0-9a-f]+)/.exec(m[2])?.[3] ?? []).map(id);
  const to = moves.flatMap(m => / to ([0-9a-f]+)$/.exec(m[2])?.[1] ?? []).map(id);
  const others = `remote_bookmarks(${moves.map(m => `~exact:${m[1].startsWith('"') ? m[1] : quoted(m[1])}`).join(' & ')}, ${at})`;
  const set = `::(${from.join(' | ')}) ~ ::(${[...to, others].join(' | ')}) ~ root()`;
  const log = async (args: string[]) => {
    const x = await Vc.run(r, ['log', '--no-graph', ...args, '-r', set, ...snapshot(op)], { ...READ, lossy: false });
    if (x.code !== 0 || x.error || x.timedOut || x.truncated || x.stdoutComplete === false) failed(x, 'jj log (the commits a push drops)');
    return x;
  };
  const all = await log(['-T', '"."']), n = all.out.length;
  if (all.out.replace(/\./g, '')) return unreadable('jj log');
  const first = await log(['--limit', '3', '-T', 'commit_id.short(12) ++ " " ++ description.first_line().escape_json() ++ "\\n"']);
  const rows = first.out.split('\n').filter(l => l).map(l => {
    const c = /^([0-9a-f]{12}) (".*")$/.exec(l);
    if (!c) return unreadable('jj log');
    let subject = '';
    for (const u of escapedUnits(JSON.parse(c[2]) as string)) { if (subject.length + u.length > 40) { subject += '…'; break; } subject += u; }
    return `${c[1]} ${subject || '(no description set)'}`;
  });
  const count = `dropping ${!n ? 'no commit' : `${n} commit${n === 1 ? '' : 's'}`} as of the last fetch`;
  return { count, named: rows.length ? `${count}: ${rows.join(', ')}${n > rows.length ? ', …' : ''}` : count };
}
/* the longest question vc-write asks (its QUESTION_LENGTH) */
const QUESTION_AT_MOST = 512;
/* p p (BOOKMARKS: the local bookmarks on the change, each by its name exactly, a new one tracked on the remote as it
   is pushed), p c (the change under the bookmark jj names for it, templates.git_push_bookmark: named once, at the
   plan, then passed by that name) and p d (the deletions of the bookmarks deleted here). The remote is the one jj
   would choose (git.push, else the only remote, else origin), passed by name to the dry runs and the push alike. */
const pushKind = (how: 'bookmarks' | 'change' | 'deleted') => writeKind('git push', how === 'deleted' ? [] : ['change'], false, async (r, op, [change]) => {
  let args: string[], what: string, names: string[] = [];
  if (how === 'bookmarks') {
    const [i, all] = await Promise.all([read(r, op, change.value), readBookmarks(r, op)]);
    names = all.filter(b => !b.remote && b.present && !b.conflict && b.commit === i.commit).map(b => b.name);
    if (!names.length) signal('user-error', `No bookmark on ${named(i)}: b c makes one, p c pushes it under a new one`);
  }
  const [target] = (await chosenRemotes(r, await remoteList(r, op), 'git.push')).names, to = '--remote=' + target;
  if (how === 'bookmarks') {
    args = [to, ...names.map(n => '--bookmark=exact:' + quoted(n))]; what = names.map(shown).join(', ');
  } else if (how === 'change') {
    const i = await read(r, op, change.value), first = await pushPlan(r, op, [to, '--change', change.value]);
    const created = /^Creating bookmark (\S+) for revision [a-z]+$/m.exec(first.dry.err)?.[1];
    if (!created && !first.changes.length) signal('user-error', nothingDone(first.dry, 'Nothing pushed'));
    const name = created ?? (first.changes.length === 1 ? PUSH_LINE.exec('  ' + first.changes[0])![1] : undefined);
    /* jj prints the name bare only when it is a plain symbol, which --named takes back as it is; a name it quotes
       (one with a blank, @, a quote…) is refused */
    if (!name || !/^[^\s"'=\\]+$/.test(name))
      return signal('user-error', `Edwin cannot tell the bookmark jj would push ${named(i)} under: push it with b c, then p p`);
    if (!created && !(await readBookmarks(r, op)).some(b => !b.remote && b.present && !b.conflict && b.name === name && b.commit === i.commit))
      return signal('user-error', `${name} is not on ${named(i)}: b s moves it there, then p p`);
    args = [to, created ? `--named=${name}=${change.value}` : '--bookmark=exact:' + quoted(name)]; what = named(i);
  } else { args = [to, '--deleted']; what = 'the deleted bookmarks'; }
  const plan = await pushPlan(r, op, args);
  if (!plan.changes.length) signal('user-error', nothingDone(plan.dry, 'Nothing pushed'));
  if (plan.remotes.length !== 1 || plan.remotes[0] !== target) return unreadable('jj git push --dry-run');
  const remote = whole(target), risky = plan.changes.some(l => !FORWARD.test(l)), lines = plan.changes.map(whole).join('; ');
  /* a destructive push names what the remote drops, by count alone when the commits do not fit the question */
  const lost = risky ? await dropped(r, op, target, plan.changes) : undefined;
  const ask = (drops?: string) => `Push to ${remote}, ${lines}${drops ? `, ${drops}` : ''}?`;
  return {
    args: () => ['git', 'push', ...args], name: `Pushing ${what} to ${remote}`, stale: PUSH_STALE,
    class: lost ? 'destructive-outward' : 'outward',
    question: !lost ? ask() : ask(lost.named).length <= QUESTION_AT_MOST ? ask(lost.named) : ask(lost.count),
    async check() { if ((await pushPlan(r, op, args)).signature !== plan.signature) signal('stale-view-stream', PUSH_STALE); },
    failed: x => remoteFailure(x, 'jj git push'),
    done: x => { const d = report(x); return { kind: 'done', text: d.changes.length ? `Pushed to ${remote}: ${d.changes.join('; ')}` : nothingDone(x, 'Nothing pushed') }; },
  };
}, { asks: true, remote: true });
/* each run unasked only for the device key of its own command */
Object.assign(Ed.vcWriteOps, { 'jj-fetch': { ...fetchKind(false), command: 'jj-git-fetch' }, 'jj-fetch-all': { ...fetchKind(true), command: 'jj-git-fetch-all' },
  'jj-push': { ...pushKind('bookmarks'), command: 'jj-git-push' }, 'jj-push-change': { ...pushKind('change'), command: 'jj-git-push-change' },
  'jj-push-deleted': { ...pushKind('deleted'), command: 'jj-git-push-deleted' } });
Ed.MODE_NAMES['jj-log-mode'] = 'jj Log';
Ed.MODE_NAMES['jj-change-mode'] = 'jj Change';
})();
