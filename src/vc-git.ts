/* git's status buffer (docs/steps.md, "The git status buffer"), as magit's status shows it: the head and its
   upstream, then the untracked files, the conflicts, the unstaged and the staged changes with their hunks, the
   stashes, the commits not yet pulled or pushed (or the recent ones when the branch has no upstream). Each part
   is a section that TAB folds; a file's hunks, and each hunk, are sections too. g r reads the repository again,
   as SPC g g does in a repository whose buffer is open, keeping the folds and point.

   Everything is read through the runner (src/vc.ts) with read subcommands only (status, diff, log), so nothing
   the repository's configuration names runs; `stash list` and `branch -vv` would be writes there. There are no
   text properties: the buffer's text is drawn from the model again on each change, and each line's row says
   what it shows (dired's way).

   s, u and x stage, unstage and discard (docs/steps.md, "Staging and discarding"): a whole file or part by its
   name (add, reset, checkout, clean), a hunk or the lines selected by a patch VcDiff.patch builds from the diff
   shown (apply), each a write through the runner, then the repository read again.

   c c, c a, c w and c f commit, amend, reword and fix up (docs/steps.md, "Committing"): the message written in
   Vc.message's buffer, given to `git commit -F -` on its standard input.

   l l shows the log, and RET on a commit the commit with its diff (docs/steps.md, "The git log and commit
   view"): the log buffer reads HEAD's history a page at a time, in the background, from the commit HEAD was when
   it opened, so the frame never waits for a long history; the revision buffer is drawn as the status buffer is,
   its files and hunks sections that TAB folds. The three buffers are views: the same drawing, rows, folds and
   motions, each with its own model.

   VcView gives that drawing to other version control: jj's log and change buffers (src/vc-jj.ts) are views of
   kind 'ext', drawn, read again and shown by their VcViewKind, folded, stepped and visited by the same commands.

   b, O, z and t in the status and log buffers branch, check out, reset, stash and tag (docs/steps.md, "Branches,
   checkout, reset, stash and tags"): each a write through the runner on what point is on (a commit, a stash) or
   what is typed (refused as a switch: a revision is resolved to its hash first, a name checked as git checks
   one), the state git leaves said exactly (local changes in the way, a conflict, a commit left behind), then the
   repository's status and log buffers read again.

   f, F and p fetch, pull and push (docs/steps.md, "Fetch, pull and push"): the current branch with its upstream,
   in the background once the command has ended, the progress in *vc-process*; the runner takes the transport's
   programs from the user's configuration alone, and asks for no credentials (they come from the user's helper
   or agent). A force push asks first and leases the remote branch at the commit the question named.

   m, A, _ and r merge, cherry-pick, revert and rebase (docs/steps.md, "Merge, cherry-pick, revert and rebase"):
   started, gone on with, skipped and aborted, in the background as the remote commands are; the state git keeps
   in the repository (readSeq) is the status header's line and its todo section, and what git stopped on is said.

   r i rebases interactively (docs/steps.md, "The interactive rebase"): the frame is git's sequence editor and
   editor (Vc's edit), the todo a buffer in git-rebase-todo-mode handed back to git.

   SPC g b blames the file the buffer visits (docs/steps.md, "Blame"): `git blame --porcelain` of the file, or of
   the buffer's text when it has changes not saved, read in the background and drawn as a view of its own in a
   window beside the file's, a line for each of the file's lines; RET on one shows its commit in the revision
   buffer.

   SPC g t is the time machine (docs/steps.md, "The time machine"): the file's committed revisions, read with
   `git log --follow`, one at a time in a buffer of the file's mode with git-timemachine-mode on, p and n stepping,
   point kept on its line.

   The status buffer's last section lists the TODO: and FIXME: lines of the tracked files (docs/steps.md, "The
   TODO section"), read with one `git grep` each time the status is read. */

(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { intern, signal, CMD } = L;
const cur = () => E.current;
const { lineNoB, lineStartB } = Ed;

/* Each read: at most this much output, and this long. A diff past the bound shows its files without hunks. */
const MAX_BYTES = 16 * 1024 * 1024;
const READ = { timeout: 120000, maxBytes: MAX_BYTES };
/* Commits listed: the recent ones of a branch with no upstream; at most so many unpulled or unpushed. */
const RECENT = 10, AHEAD_MAX = 100;

interface GitCommit { oid: string; hash: string; subject: string }
/* A stash: its name (stash@{N}), the commit it is, and its subject. */
interface GitStash { name: string; oid: string; subject: string }
/* A file of a section, including its porcelain record (modes and HEAD/index object ids) and the attached diff. */
interface GitFile { path: string; orig: string | null; label: string; record: string; gitlink: boolean; diff: VcDiffFile | null }
interface GitStatusData {
  inventory: string | null; headers: string; ref: string | null;
  branch: string | null; oid: string | null; stashCount: number;
  upstream: string | null; gone: boolean; ahead: number; behind: number;
  untracked: GitFile[]; unmerged: GitFile[]; unstaged: GitFile[]; staged: GitFile[];
}
interface GitModel extends GitStatusData {
  indexRevision: string | null;
  head: GitCommit | null; merge: GitCommit | null;
  notes: { unstaged: string | null; staged: string | null };
  places: Map<string, StatusPlace | undefined>;
  untrackedPaths: string[] | null;
  stashes: GitStash[]; unpulled: GitCommit[]; unpushed: GitCommit[]; recent: GitCommit[];
  /* the merge, cherry-pick, revert or rebase in progress (null: none) */
  seq: GitSeq | null;
  /* the TODO and FIXME lines of the tracked files (at most TODO_MAX), how many there are, and why they are not
     listed (null: they are) */
  todos: GitMark[]; todoCount: number; todoNote: string | null;
}
/* A TODO or FIXME line: its file (from the repository's root), its line (from 1), its keyword, and its text after
   the keyword's colon. */
interface GitMark { path: string; line: number; keyword: string; text: string }
/* A merge, cherry-pick, revert or rebase in progress, or a `git am` (shown, never gone on with here), as git's files
   say it: the commit it stopped at (a merge's: the commit merged; null between two steps); for a rebase, the branch
   rebased (null: a detached HEAD), the commit it goes onto, the commit the branch was at, and the step it is at of
   how many (git am's too); the steps still to do, as the todo lists them. */
type GitSeqOp = 'merge' | 'cherry-pick' | 'revert' | 'rebase' | 'am';
interface GitTodo { text: string; oid: string | null }
/* A rebase's own: TOKEN compares it whole; EXEC, its todo has an exec line; READABLE, its todo could be read;
   AUTOSTASH, git stashed local changes as it began, which ending it applies; UPDATE_REFS, it moves other branches
   as it goes (update-refs); LAST, the verb of the last todo line done (`merge` for a merge it stopped at). */
interface GitSeq { op: GitSeqOp; current: GitCommit | null; branch: string | null; onto: GitCommit | null; orig: string | null; step: number; of: number; todo: GitTodo[];
  rebase?: { token: readonly unknown[]; exec: boolean; readable: boolean; autostash: boolean; updateRefs: boolean; last: string | null } }
/* A section: its id (the ids of its parents and its own key, joined by NUL), the line of its heading and the
   line past its end, whether it has a body to fold, its parent and children. */
interface GitSection { id: string; start: number; end: number; body: boolean; parent: GitSection | null; children: GitSection[] }
/* A line as drawn: its id (what point is kept on across a redraw), the innermost section it is in, its faces as
   [from, to, face] from the line's start, the file and line (from 1) RET visits, the commit it names (what c f fixes
   up: one in HEAD's history), the revision RET shows (any commit line, a stash's too), and, MORE, that RET there
   reads the log's next page; on a stash's line, the stash (what z a, z p and z k act on). */
interface GitRow { id: string; sec: GitSection; spans: [number, number, number][]; visit?: { path: string; line: number }; at?: GitAt; revisionFile?: VcDiffFile; commit?: string; show?: string; more?: boolean; stash?: GitStash }
type GitExtra = Pick<GitRow, 'visit' | 'at' | 'revisionFile' | 'commit' | 'show' | 'more' | 'stash'>;
/* What s, u and x act on at a line: a part of the status (its heading: FILE null), a file of it, one of the file's
   hunks (by its index in FILE.diff.hunks), or a line of that hunk (by its index in hunk.lines). */
type GitPart = 'untracked' | 'unmerged' | 'unstaged' | 'staged';
interface GitAt { part: GitPart; file: GitFile | null; hunk?: number; line?: number }
/* A log entry: the full and the short hash, the refs at it (%D), the author, the date and the subject. */
interface GitLogEntry { oid: string; hash: string; refs: string; author: string; date: string; subject: string }
/* The log: the commit it starts from (null: no commit yet), the commits read so far, whether there are more,
   what is being read (the log again from HEAD, or the next page; null: nothing), and why the last read failed
   (null: it did not). */
interface GitLogRefs { tip: string | null; names: Map<string, string> }
interface GitLog { refs?: GitLogRefs; commits: GitLogEntry[]; more: boolean; reading: 'all' | 'next' | null; note: string | null; layout?: EdHistoryLayout }
/* A commit as the revision buffer shows it: its hash, parents, author and committer with their dates, the
   refs at it, its message, and its diff against its first parent (or why it is not shown). */
interface GitShow { oid: string; parents: string[]; author: string; authorDate: string; committer: string; committerDate: string; refs: string; message: string; files: VcDiffFile[]; note: string | null }
/* A view: a buffer of the repository REPO drawn from its model, with its folds, the rows drawn last, the
   sections, and the number of the latest read (a read started earlier draws nothing). */
interface GitViewBase { repo: VcRepo; folds: Map<string, boolean>; rows: GitRow[]; top: GitSection; seq: number }
interface GitStatus extends GitViewBase {
  kind: 'status'; model: GitModel; display: StatusDisplay;
  opening?: { refreshNeeded: boolean };
}
interface GitLogView extends GitViewBase { kind: 'log'; log: GitLog }
interface GitShowView extends GitViewBase { kind: 'show'; show: GitShow }
/* a view another module draws (VcView.open): its kind and its model, which only that kind reads */
interface GitExtView extends GitViewBase { kind: 'ext'; ext: VcViewKind; model: unknown }
/* A file's blame: FILE (absolute) is PATH in the repository; a line for each of its lines (null until read),
   whether it is being read, why the last read failed (null: it did not), and the line point goes to once it is
   read (null: none). */
interface GitBlameCommit { oid: string; author: string; date: string; uncommitted: boolean }
interface GitBlameLine { commit: GitBlameCommit; text: string }
interface GitBlame { file: string; path: string; lines: GitBlameLine[] | null; reading: boolean; note: string | null; line: number | null; layout?: EdHistoryLayout }
interface GitBlameView extends GitViewBase { kind: 'blame'; blame: GitBlame }
type GitView = GitStatus | GitLogView | GitShowView | GitExtView | GitBlameView;
const VIEW_MODES = new Set(['git-status-mode', 'git-log-mode', 'git-revision-mode', 'git-blame-mode']);

/* Buffer-local variables and a generated name are not provenance. Only a host
   allocation is registered here, and only draw() advances its text revision. */
interface OwnedView { view: GitView; marker: object; mode: string; name: string; version: number }
const ownedViews = new WeakMap<EdBuffer, OwnedView>();
function ownView(b: EdBuffer, view: GitView) {
  // Compare-capable views expose only their directory to legacy consumers.
  // A buffer-local marker cannot replace the row, model or historical file.
  const marker = view.kind === 'log' || view.kind === 'blame' ? view
    : Object.freeze({ kind: view.kind, get repo() { return view.repo; } });
  b.gitView = marker;
  ownedViews.set(b, { view, marker, mode: b.mode, name: b.name, version: b.ver });
}
function ownsView(b: EdBuffer, o: OwnedView) {
  return o.marker === b.gitView && o.version === b.ver && o.mode === b.mode && o.name === b.name &&
    !b.file && b.readOnly && Ed.bufferLive(b);
}
function viewOf(b: EdBuffer): GitView {
  const o = ownedViews.get(b);
  if (!o) return signal('user-error', 'Not a git buffer') as never;
  if (!ownsView(b, o))
    return signal('user-error', 'Stale version control display; no longer the issued rows') as never;
  return o.view;
}
const verifyDisplay = (b: EdBuffer, repo: VcRepo, check: (fork: VcRepo) => Promise<void>, frame = Ed.frameContext()) =>
  Ed.worktreeDisplay.verify(b, repo, check, frame);
const resetDisplayCheck = (b: EdBuffer) => Ed.worktreeDisplay.reset(b);
const checkedDisplay = (b: EdBuffer) => Ed.worktreeDisplay.require(b);
Ed.vcViewRepo = b => ownedViews.has(b) ? viewOf(b).repo : undefined;
const statusOf = (b: EdBuffer) => { const v = viewOf(b); return v.kind === 'status' ? v : signal('user-error', 'Not a git status buffer') as never; };
const logOf = (b: EdBuffer) => { const v = viewOf(b); return v.kind === 'log' ? v : signal('user-error', 'Not a git log buffer') as never; };
const buffersOf = (r: VcRepo, kind: GitView['kind']) => E.buffers.filter(x => { const v = ownedViews.get(x)?.view; return !!v && v.kind === kind && v.repo.root === r.root; });
const repoName = (r: VcRepo) => r.root.slice(r.root.lastIndexOf('/') + 1) || '/';
/* A name as a line shows it: a control character would break the line. */
const shown = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, '?');
const { pathLabel } = Vc;
const pathPair = (path: string, orig: string | null) => orig === null ? pathLabel(path) : `${pathLabel(orig)} -> ${pathLabel(path)}`;
const join = (root: string, p: string) => (root === '/' ? '/' : root + '/') + p;

/* ---------- reading the repository ---------- */
const X_LABEL: Record<string, string> = { M: 'modified', T: 'new type', A: 'new file', D: 'deleted', R: 'renamed', C: 'copied' };
const U_LABEL: Record<string, string> = { DD: 'both deleted', AU: 'added by us', UD: 'deleted by them', UA: 'added by them', DU: 'deleted by us', AA: 'both added', UU: 'both modified' };

/* The first N fields of a porcelain entry, split at spaces, and the rest of it (a path may hold spaces). */
function fields(entry: string, n: number): [string[], string] {
  const f: string[] = [];
  let at = 0;
  for (let k = 0; k < n; k++) { const sp = entry.indexOf(' ', at); if (sp < 0) signal('error', `git status printed an entry Edwin cannot read: ${shown(entry)}`); f.push(entry.slice(at, sp)); at = sp + 1; }
  return [f, entry.slice(at)];
}

function failed(x: EdProcResult, what: string): never {
  const why = x.error || (x.timedOut ? 'it took too long' : x.truncated ? 'its output was too long' : x.stdoutComplete === false ? 'its output was incomplete' : `exit ${x.code}`);
  return signal('process-error', `${what} failed (${why}): see *vc-process*`) as never;
}
const badRead = (x: EdProcResult) => x.error || x.timedOut || x.truncated || x.stdoutComplete === false;

/* Never split a hostile NUL stream into an unbounded array. A path/ref
   over the record limit cannot be represented losslessly in a status row. */
function* statusFields(text: string) {
  for (let at = 0, count = 0; at < text.length; count++) {
    const end = text.indexOf('\0', at);
    if (end < 0 || end - at > LINE_LIMIT || count >= 2 * STATUS_LIMIT + 16)
      signal('user-error', 'Git status inventory exceeds the display limit');
    yield text.slice(at, end); at = end + 1;
  }
}

/* Keep the exact bounded porcelain bytes for verification. */
async function porcelain(r: VcRepo, specs: string[] = []) {
  const x = await Vc.run(r, ['status', '--porcelain=v2', '--branch', specs.length ? '--no-ahead-behind' : '--show-stash',
    '-z', '--untracked-files=normal', '--find-renames', '--', ...specs], { ...READ, rawStdout: true, lossy: true });
  if (x.code !== 0 || x.signal || badRead(x)) failed(x, 'git status');
  return x.out;
}
const statusDecoder = typeof TextDecoder !== 'undefined' && new TextDecoder('utf-8', { ignoreBOM: true });
function statusText(raw: string) {
  if (!/[^\x00-\x7f]/.test(raw)) return raw;
  const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
  return statusDecoder ? statusDecoder.decode(bytes) :
    (globalThis.__n as EdNatives & { decodeUtf8(b: Uint8Array, normalize: false, lossy: true): string }).decodeUtf8(bytes, false, true);
}
/* Git -z output carries bytes, not a locale string. If a name cannot round-trip
   as UTF-8, retain its high bytes as lone surrogates for display only. */
const pathDecoder = typeof TextDecoder !== 'undefined' && new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function gitPath(raw: string): string {
  if (!/[^\x00-\x7f]/.test(raw)) return raw;
  const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
  if (pathDecoder) {
    try { return pathDecoder.decode(bytes); } catch { /* not UTF-8 */ }
  } else {
    const text = (globalThis.__n as EdNatives & EdNativeFileDecoder).decodeUtf8(bytes);
    if (text !== null) return text;
  }
  return raw.replace(/[\x80-\xff]/g, c => String.fromCharCode(0xdc00 + c.charCodeAt(0)));
}
/* Some supporting status reads still decode lossily. Neither a raw pathname
   nor the replacement character may be used as evidence for an action. */
const displayOnlyPath = (p: string) => !p.isWellFormed() || p.includes('�');
/* Porcelain shortens a symbolic ref and uses the legal branch name
   "(detached)" as a marker. Keep the actual full ref (or real detachment). */
async function statusRef(r: VcRepo): Promise<string | null> {
  const x = await Vc.run(r, ['symbolic-ref', '--quiet', 'HEAD'], { timeout: READ.timeout, maxBytes: LINE_LIMIT, rawStdout: true });
  if (x.code === 1 && !x.signal && !x.out && !badRead(x)) return null;
  if (x.code !== 0 || x.signal || badRead(x) || !/^refs\/[^\0\n]+\n$/.test(x.out)) failed(x, 'git symbolic-ref');
  return x.out.slice(0, -1);
}
async function readStatus(r: VcRepo, specs?: string[]) {
  const [inventory, ref] = await Promise.all([porcelain(r, specs), statusRef(r)]);
  return parseStatus(r, inventory, ref);
}
async function parseStatus(r: VcRepo, inventory: string, ref: string | null): Promise<GitStatusData> {
  const short = ref?.replace(/^refs\/heads\//, '') ?? null;
  const m: GitStatusData = {
    inventory, headers: '', ref,
    branch: short === null ? null : statusText(short), oid: null, stashCount: 0, upstream: null, gone: false, ahead: 0, behind: 0,
    untracked: [], unmerged: [], unstaged: [], staged: [],
  };
  const tokens = statusFields(inventory);
  let deadline = performance.now() + 4, hasOid = false, hasHead = false;
  for (const raw of tokens) {
    if (performance.now() >= deadline) { await statusTurn(r); deadline = performance.now() + 4; }
    const t = raw.startsWith('# ') ? statusText(raw) : gitPath(raw);
    if (!t) continue;
    if (t.startsWith('# ')) {
      m.headers += raw + '\0';
      const [k, ...rest] = t.slice(2).split(' '), v = rest.join(' ');
      if (k === 'branch.oid') {
        if (v !== '(initial)' && !OID.test(v)) return signal('user-error', 'Invalid HEAD in Git status');
        hasOid = true; m.oid = v === '(initial)' ? null : v;
      } else if (k === 'branch.head') {
        if (raw.slice('# branch.head '.length) !== (short ?? '(detached)')) return signal('user-error', 'Stale Git status snapshot');
        hasHead = true;
      } else if (k === 'branch.upstream') { m.upstream = v; m.gone = true; }
      else if (k === 'branch.ab') { const ab = /^\+(\d+) -(\d+)$/.exec(v); if (ab) { m.ahead = +ab[1]; m.behind = +ab[2]; m.gone = false; } }
      else if (k === 'stash') m.stashCount = +v || 0;
      continue;
    }
    const kind = t[0];
    if (kind === '?') { m.untracked.push({ path: t.slice(2), orig: null, label: '', record: raw, gitlink: false, diff: null }); continue; }
    if (kind === 'u') {
      const [f, path] = fields(t, 10);
      m.unmerged.push({ path, orig: null, label: U_LABEL[f[1]] || f[1], record: raw, gitlink: f[2].startsWith('S'), diff: null });
      continue;
    }
    if (kind !== '1' && kind !== '2') continue;   // '!' (ignored) is not asked for
    const [f, path] = fields(t, kind === '2' ? 9 : 8);
    const source = kind === '2' ? tokens.next().value : null, [x, y] = f[1];
    if (source === undefined) return signal('user-error', 'Incomplete rename in Git status');
    const orig = source === null ? null : gitPath(source), record = source === null ? raw : raw + '\0' + source;
    const gitlink = f[3] === '160000' || f[4] === '160000' || f[5] === '160000';
    const of = (c: string) => ({ path, orig: (c === 'R' || c === 'C') ? orig : null, label: X_LABEL[c] || c, record, gitlink, diff: null });
    if (x !== '.') m.staged.push(of(x));
    if (y !== '.') m.unstaged.push(of(y));
  }
  if (!hasOid || !hasHead) return signal('user-error', 'Missing HEAD in Git status');
  return m;
}

/* The diff git HEAD prints (`diff`, `diff --cached` for the staged one, a `show` of a commit), with REVS after its
   switches, parsed, or why it is not shown. Strict UTF-8 unless LOSSY: a patch is never built from a lossy text,
   so a diff staging reads that is not UTF-8 shows its files without hunks; one only shown (a commit's) is read
   lossily, a byte that is not UTF-8 shown as U+FFFD. */
async function readDiff(r: VcRepo, head: string[], revs: string[] = [], lossy = false, specs: string[] = [], expected?: VcDiffFile): Promise<{ files: VcDiffFile[]; note: string | null }> {
  const x = await Vc.run(r, [...head, ...VcDiff.gitArgs, '--find-renames', '--full-index', ...revs, '--', ...specs], { ...READ, lossy });
  if (x.error) return { files: [], note: 'the diff is not shown: its text is not UTF-8' };
  if (x.truncated) return { files: [], note: `the diff is not shown: it is larger than ${MAX_BYTES / 1024 / 1024} MiB` };
  if (x.stdoutComplete === false) return { files: [], note: 'the diff is not shown: its output was incomplete' };
  if (x.code !== 0 || x.timedOut) failed(x, `git ${head[0]}`);
  // The verification reads a single selected file in strict UTF-8. Identical
  // complete Git output already has a parsed, path-checked representation.
  if (expected && x.out === expected.text) return { files: [expected], note: null };
  try { return { files: VcDiff.parse(x.out), note: null }; }
  catch (e) { return { files: [], note: e instanceof RangeError ? e.message : 'the diff is not shown: Edwin cannot read what git printed (see *vc-process*)' }; }
}

/* The display abbreviation is never passed back to Git as a revision. */
async function readLog(r: VcRepo, args: string[]): Promise<GitCommit[]> {
  const x = await Vc.run(r, ['log', '--format=%H%x00%h%x00%s', ...args, '--'], { ...READ, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git log');
  return x.out.split('\n').filter(l => l).map(l => {
    const [oid, hash, ...subject] = l.split('\0');
    return { oid, hash, subject: subject.join(' ') };
  });
}
/* The stashes, from the stash's reflog (log -g is a read; `git stash list` would keep the repository's
   signature programs). */
async function readStashes(r: VcRepo): Promise<GitStash[]> {
  const x = await Vc.run(r, ['log', '--walk-reflogs', '--max-count=1025', '--format=%gd%x00%H%x00%gs', 'refs/stash', '--'], { ...READ, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git log of the stashes');
  if (x.out.split('\n', 1026).length > 1025) signal('user-error', 'Too many stashes for the status display');
  return x.out.split('\n').filter(l => l).map(l => { const [name, oid, ...subject] = l.split('\0'); return { name, oid, subject: subject.join(' ') }; });
}

/* The lines of a todo (a rebase's git-rebase-todo, the sequencer's todo) still to do, comments and blank lines left
   out: each as `VERB HASH SUBJECT` (the hash shortened, the `# ` git puts before a subject dropped), with the commit
   it names (null: a line that names none, an exec's or a label's). */
async function todoOf(r: VcRepo, text: string | null): Promise<GitTodo[]> {
  const todo: GitTodo[] = [], lines = /[^\n]+/g;
  let nextTurn = 64 << 10;
  for (let m; text && (m = lines.exec(text));) {
    if (lines.lastIndex >= nextTurn) {
      await statusTurn(r);
      nextTurn = lines.lastIndex + (64 << 10);
    }
    const l = m[0].trim();
    if (!l || l.startsWith('#')) continue;
    if (todo.length === 1024) signal('user-error', 'Too many pending sequencer steps for the status display');
    const [verb, id = ''] = l.split(/\s+/, 2);
    if (!/^(pick|p|reword|r|edit|e|squash|s|fixup|f|drop|d|revert)$/.test(verb) || !/^[0-9a-f]{4,64}$/.test(id)) {
      todo.push({ text: shown(l), oid: null }); continue;
    }
    const rest = l.slice(l.indexOf(id) + id.length).trim().replace(/^# /, '');
    todo.push({ text: shown(`${verb} ${id.slice(0, 7)}${rest ? ' ' + rest : ''}`), oid: id });
  }
  /* A todo may hold Git-generated abbreviated object names. Resolve them as object prefixes, never as refs. */
  const ids = [...new Set(todo.flatMap(t => t.oid ? [t.oid] : []))];
  const byId = new Map<string, string | null>();
  for (let k = 0; k < ids.length; k += 256) {
    const batch = ids.slice(k, k + 256);
    const x = await Vc.run(r, ['rev-parse', ...batch.map(id => '--disambiguate=' + id)], READ);
    if (x.code !== 0 || badRead(x)) failed(x, 'git rev-parse');
    const matches = [...new Set(x.out.split('\n').filter(oid => OID.test(oid)))];
    for (const id of batch) {
      const hits = matches.filter(oid => oid.startsWith(id));
      byId.set(id, hits.length === 1 ? hits[0] : null);
    }
  }
  for (const t of todo) if (t.oid) t.oid = byId.get(t.oid) ?? null;
  return todo;
}

/* Git's full and abbreviated shell-step verbs. Match at a step boundary, not in a commit subject. */
const hasExec = (todo: string) => /^[ \t\r]*(?:exec|x)(?=[ \t\r\n]|$)/m.test(todo);
async function requireExecTrust(r: VcRepo) {
  if (!Ed.proc.projectTrusted(r.root) && !await Ed.proc.requestProjectTrust(r.root))
    signal('user-error', 'Executable rebase todo steps require a trusted project; the todo was not run');
}
const OID = /^[0-9a-f]{40,64}$/;
const PSEUDO = ['CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'MERGE_AUTOSTASH'];
/* What R is in the middle of, read from git's own files: the directories a rebase (rebase-merge, rebase-apply; git
   am's rebase-apply holds `applying`) and a sequence of picks or reverts (sequencer) keep, MERGE_HEAD (a file
   always), and the pseudorefs CHERRY_PICK_HEAD, REVERT_HEAD and REBASE_HEAD by their exact names, as git status
   reads them: never by git's rules for a name typed (refs/NAME, refs/tags/NAME, refs/heads/NAME, ...), under which
   a branch or a tag of that name would be taken for an operation in progress; MERGE_AUTOSTASH, the stash a merge
   begun with merge.autoStash keeps (git applies it as the merge ends), is read the same way. In a files repository each is the
   file there; in a reftable one (`rev-parse --show-ref-format`; a git older than 2.45, which has no reftable,
   prints a switch it does not know back) each is a root ref, listed by `for-each-ref --include-root-refs` (git 2.46; only a
   reftable repository needs it). The paths come from `rev-parse --git-path`, so a linked worktree's own are read.
   Precedence as git status has it: a rebase (or am), a merge, a pick, a revert, then a sequence stopped between
   two of its steps (its todo's first word says which). Reads only. */
const seqNames = ['rebase-merge', 'rebase-apply', 'sequencer', 'MERGE_HEAD', ...PSEUDO];
async function gitStatePaths(r: VcRepo, index = false) {
  const x = await Vc.run(r, ['rev-parse', '--show-ref-format', ...seqNames.flatMap(p => ['--git-path', p]),
    ...(index ? ['--path-format=absolute', '--shared-index-path'] : [])], { ...READ, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git rev-parse');
  const fields = x.out.replace(/\n$/, '').split('\n'), n = 1 + seqNames.length;
  if (fields.length !== n && (!index || fields.length !== n + 1)) signal('user-error', 'Cannot identify Git administration paths');
  return fields;
}
/* The pseudorefs of PSEUDO that hold a commit, by their exact names: in a reftable repository (FORMAT) root refs, else
   the files at the paths PSEUDO, whose first line FIRST reads. */
async function pseudoHeads(r: VcRepo, format: string, pseudo: string[], first: (p: string) => Promise<string>): Promise<Map<string, string>> {
  const heads = new Map<string, string>();
  if (format === 'reftable') {
    const hx = await Vc.run(r, ['for-each-ref', '--include-root-refs', '--format=%(refname)%00%(objectname)', ...PSEUDO], { ...READ, lossy: true });
    if (hx.code !== 0 || badRead(hx)) failed(hx, 'git for-each-ref');
    for (const l of hx.out.split('\n')) { const [name, oid] = l.split('\0'); if (PSEUDO.includes(name) && OID.test(oid)) heads.set(name, oid); }
  } else {
    /* set in PSEUDO's order, not as the reads end: the map's order is part of seqState's key */
    const oids = await Promise.all(PSEUDO.map((_, i) => first(pseudo[i])));
    PSEUDO.forEach((name, i) => { if (OID.test(oids[i])) heads.set(name, oids[i]); });
  }
  return heads;
}
/* The first line of git's file P (relative to R's root, else absolute), trimmed; '' when there is none. */
async function gitFileLine(r: VcRepo, p: string): Promise<string> {
  const files = Ed.host.files, file = p.startsWith('/') ? p : join(r.root, p);
  if (!files?.readRegularTextAsync) {
    if (!files?.tree?.entry(file)) return '';
    return signal('user-error', 'Cannot inspect Git metadata without bounded asynchronous file reads') as never;
  }
  const text = await files.readRegularTextAsync(file, 16 << 10) ?? '', end = text.indexOf('\n');
  return (end < 0 ? text : text.slice(0, end)).trim();
}
/* PAST_REBASE: a merge, cherry-pick or revert also behind a stopped rebase or am, as git reset sees it */
async function readSeq(r: VcRepo, rebaseStateOnly = false, statePaths?: string[], pastRebase = false): Promise<GitSeq | null> {
  const [format, ...paths] = statePaths ?? await gitStatePaths(r);
  const [rm, ra, sq, mh, ...pseudo] = paths.map(p => (p.startsWith('/') ? p : join(r.root, p)));
  const files = Ed.host.files;
  if (!files || !files.tree || !mh) return null;
  // Scalar metadata and multi-line todos use different descriptor limits.
  const read = async (p: string, limit = 16 << 10) => {
    if (files.readRegularTextAsync) return files.readRegularTextAsync(p, limit);
    if (!files.tree!.entry(p)) return null;
    return signal('user-error', 'Cannot inspect Git metadata without bounded asynchronous file reads') as never;
  };
  const isDir = (p: string) => { try { const e = files.tree!.entry(p); return !!e && e.kind === 'dir'; } catch (e) { return false; } };
  const isThere = (p: string) => { try { return !!files.tree!.entry(p); } catch (e) { return true; } };   // unreadable: taken as there
  const first = async (p: string) => {
    const text = await read(p) ?? '', end = text.indexOf('\n');
    return (end < 0 ? text : text.slice(0, end)).trim();
  };
  const num = async (p: string) => { const n = parseInt(await first(p), 10); return Number.isFinite(n) ? n : 0; };
  const heads = await pseudoHeads(r, format, pseudo, first);
  const commit = async (oid: string | undefined): Promise<GitCommit | null> => (oid && OID.test(oid) ? (await readLog(r, ['--max-count=1', oid]))[0] || { oid, hash: oid.slice(0, 7), subject: '' } : null);
  const none: GitSeq = { op: 'merge', current: null, branch: null, onto: null, orig: null, step: 0, of: 0, todo: [] };
  const dir = pastRebase ? null : isDir(rm) ? rm : isDir(ra) ? ra : null;
  if (dir) {
    const apply = dir === ra, at = (f: string) => dir + '/' + f;
    const [step, of] = await Promise.all([num(at(apply ? 'next' : 'msgnum')), num(at(apply ? 'last' : 'end'))]);
    if (apply && await read(at('applying')) !== null) return { ...none, op: 'am', step, of };
    /* head-name whole, but for its line's end: a branch's name may end in a character trim() takes for a space */
    const [headText, orig, ontoOid, done, raw, refsText] = await Promise.all([read(at('head-name')), first(at('orig-head')), first(at('onto')),
      read(at(apply ? 'original-commit' : 'done'), 1 << 20), apply ? '' : read(at('git-rebase-todo'), 1 << 20), apply ? null : read(at('update-refs'), 1 << 20)]);
    const head = (headText ?? '').replace(/\n$/, ''), stopped = heads.get('REBASE_HEAD');
    const autostash = isThere(at('autostash')), updateRefs = !!refsText?.trim();
    const last = apply ? null : (done ?? '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).at(-1)?.split(/\s/)[0] ?? null;
    /* The original operation, its pinned commits and its current step. A replaced operation can have the same
       branch and stopped commit; the private state file's identity and the actual todo/progress also count. */
    const token = [dir, files.stamp?.(at('orig-head')), head, orig, ontoOid, stopped, step, of, done, raw, autostash, refsText];
    const [current, onto] = rebaseStateOnly ? [null, null] : await Promise.all([commit(stopped), commit(ontoOid)]);
    return {
      op: 'rebase', current, branch: head.startsWith('refs/heads/') ? head.slice(11) : null, onto, orig: OID.test(orig) ? orig : null,
      step, of, todo: rebaseStateOnly ? [] : await todoOf(r, raw),
      rebase: { token, exec: raw !== null && hasExec(raw), readable: raw !== null, autostash, updateRefs, last },
    };
  }
  if (rebaseStateOnly) return null;
  const merging = await first(mh);
  if (OID.test(merging)) return { ...none, current: await commit(merging) };
  /* the todo's first line is the step it stopped at, done or not: git goes on from the line after it */
  const todo = isDir(sq) ? await todoOf(r, await read(sq + '/todo', 1 << 20)) : [];
  for (const [ref, op] of [['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']] as const)
    if (heads.has(ref)) return { ...none, op, current: await commit(heads.get(ref)), todo: todo.slice(1) };
  if (todo.length) return { ...none, op: todo[0].text.startsWith('revert ') ? 'revert' : 'cherry-pick', todo: todo.slice(1) };
  return null;
}

/* The TODO section: a keyword as a word, then an optional `(...)`, then a colon (magit-todos' default suffix), as
   git grep's extended expression and as JavaScript's, which takes the line apart. At most TODO_MAX lines are
   listed, each cut at TODO_COLS characters; git grep is given TODO_TIME. */
const TODO_ERE = '(^|[^[:alnum:]_])(TODO|FIXME)(\\([^)]*\\))?:';
const TODO_RE = /(?:^|[^A-Za-z0-9_])(TODO|FIXME)(?:\([^)]*\))?:/;
const TODO_MAX = 200, TODO_COLS = 200, TODO_TIME = 10000;
/* The TODO and FIXME lines of R's tracked files as their work tree has them, by `git grep`: the switches fix the
   output's shape against the user's and the repository's grep.patternType, grep.column, grep.lineNumber,
   grep.fullName and color.grep; the runner adds --no-textconv and --no-recurse-submodules. Binary files are left
   out (-I). Exit 1 is no line found. Only the match text is decoded lossily; a failure is the section's
   note, never the status's. */
async function readTodos(r: VcRepo, specs: string[] = []): Promise<{ todos: GitMark[]; count: number; note: string | null }> {
  const x = await Vc.run(r, ['grep', '--no-color', '--no-column', '--full-name', '-n', '-z', '-I', '-E', '-e', TODO_ERE, '--', ...specs],
    { timeout: TODO_TIME, maxBytes: MAX_BYTES, rawStdout: true, lossy: true });
  const none = (note: string) => ({ todos: [], count: 0, note: 'the TODOs are not listed: ' + note });
  if (x.timedOut) return none(`git grep took longer than ${TODO_TIME / 1000} s`);
  if (x.truncated) return none(`git grep printed more than ${MAX_BYTES / 1024 / 1024} MiB`);
  if (x.stdoutComplete === false) return none('git grep printed incomplete output');
  if (x.code === 1 && !x.error) return { todos: [], count: 0, note: null };
  if (x.code !== 0 || x.error) return none(`git grep failed (${x.error || `exit ${x.code}`}): see *vc-process*`);
  /* `PATH NUL LINE NUL TEXT LF`, one after another: a path may hold a newline, the text cannot */
  const todos: GitMark[] = [], out = x.out;
  let count = 0, deadline = performance.now() + 4;
  for (let at = 0; at < out.length;) {
    if (performance.now() >= deadline) { await statusTurn(r); deadline = performance.now() + 4; }
    const a = out.indexOf('\0', at), b = a < 0 ? -1 : out.indexOf('\0', a + 1), e = b < 0 ? -1 : out.indexOf('\n', b + 1);
    if (e < 0 || !/^[1-9]\d*$/.test(out.slice(a + 1, b))) return none('git grep printed a line Edwin cannot read');
    const path = out.slice(at, a), line = +out.slice(a + 1, b), text = out.slice(b + 1, e).replace(/\r$/, ''), m = TODO_RE.exec(text);
    at = e + 1;
    if (!m) continue;   // the two expressions agree on what they take; a line JavaScript does not take is left out
    if (++count > TODO_MAX) continue;
    const rest = statusText(text.slice(m.index + m[0].length)).trim();
    todos.push({ path: gitPath(path), line, keyword: m[1], text: rest.length > TODO_COLS ? rest.slice(0, TODO_COLS) + MARK : rest });
  }
  return { todos, count, note: null };
}

/* Match only reversible path identities, including a rename's source.
   A C-quoted invalid path must not take the place of a differently encoded valid one. */
function attachDiffs(files: GitFile[], diffs: VcDiffFile[]) {
  const by = new Map<string, VcDiffFile | null>();
  for (const d of diffs) {
    if (d.notUtf8 || d.status === 'unmerged' || d.oldPath?.includes('�') || d.newPath?.includes('�')) continue;
    const path = (d.newPath ?? d.oldPath)!;
    by.set(path, by.has(path) ? null : d);
  }
  for (const f of files) {
    const d = by.get(f.path);
    const orig = d?.status === 'renamed' || d?.status === 'copied' ? d.oldPath : null;
    if (d && f.orig === orig) f.diff = d;
  }
}

function* filePaths(files: GitFile[]) {
  for (const f of files) {
    if (f.orig !== null) yield f.orig;
    yield f.path;
  }
}

/* Exact pathspec matches. Whole-file writes must also account for clean
   tracked matches, which porcelain cannot report. */
async function matchedPaths(r: VcRepo, specs: string[], cached: boolean): Promise<string[] | null> {
  const x = await Vc.run(r, ['ls-files', ...(cached ? ['--cached', '--deduplicate'] : []), '--others', '--exclude-standard', '-z', '--', ...specs], { ...READ, lossy: true });
  if (x.code !== 0 || x.signal || badRead(x)) return null;
  const paths = [];
  for (const p of statusFields(x.out)) {
    if (paths.length >= STATUS_LIMIT) return null;
    if (p) paths.push(p);
  }
  return paths;
}

interface StatusPlace { key: string; rootRevision?: string; listed?: EdListedFile }
/* The native POSIX listed revision is the entry identity, size, mtime and
   ctime (including nanoseconds). A pathname stamp is not such a receipt.
   Never reopen a selected pathname merely to fingerprint its contents. */
type StatusDirs = Map<string, EdFileEntry | null>;
function statusPlace(r: VcRepo, path: string, dirs?: StatusDirs): StatusPlace | undefined {
  const files = Ed.host.files, tree = files?.tree, p = path.replace(/\/$/, '');
  if (!tree || !p || displayOnlyPath(p) || p.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) return;
  try {
    const ancestor = (name: string) => {
      if (!dirs) return tree.entry(name);
      if (!dirs.has(name)) dirs.set(name, tree.entry(name));
      return dirs.get(name)!;
    };
    let parent = r.root;
    const root = ancestor(parent);
    if (root?.kind !== 'dir' || !root.revision) return;
    const dir = root.revision, ancestry = [dir];
    for (let k = p.indexOf('/'); k >= 0; k = p.indexOf('/', k + 1)) {
      const current = join(r.root, p.slice(0, k)), e = ancestor(current);
      if (e === null) return { key: JSON.stringify([parent, ancestry, 'missing']) };
      if (!e.revision) return;
      // An identified regular file proves ENOTDIR for this descendant. Do
      // not probe through it, a symlink, or an unrecognized entry kind.
      if (e.kind === 'file') return { key: JSON.stringify([current, ancestry, 'blocked', e.revision]) };
      if (e.kind !== 'dir') return;
      ancestry.push(e.revision); parent = current;
    }
    const abs = join(r.root, p), e = tree.entry(abs);
    if (!e) return { key: JSON.stringify([parent, ancestry, 'missing']) };
    if (!e.revision || e.kind === 'other') return;
    return { key: JSON.stringify([ancestry, e.kind, e.revision, e.referent, e.mode, e.target]), rootRevision: dir,
      listed: { parentIdentity: ancestry[ancestry.length - 1], entryRevision: e.revision,
        referent: e.kind === 'link' ? e.referent : e.revision, size: e.size, mtime: e.mtime } };
  } catch { return undefined; } // Unverifiable files can be displayed but cannot authorize a visit or write.
}

async function statusTurn(r: VcRepo, ms = 0) {
  const turn = Promise.withResolvers<void>();
  setTimeout(turn.resolve, ms); await turn.promise;
  Vc.worktreeScopeOf?.(r)?.check(); // Legacy commit eligibility can parse porcelain without a request handle.
}

/* Missing metadata is retained as a refusal, never upgraded by a later
   section for the same path. Verify selected identities again after Git's
   own status/patch reads, as close as possible to the operation boundary. */
async function statusPlaces(r: VcRepo, paths: Iterable<string>, places: GitModel['places'], verify = false) {
  // Siblings share ancestry, not a file receipt. Fence each synchronous
  // pass at both ends; a cache is never carried across a yield or Git read.
  const dirs: StatusDirs = new Map(), verifyDirs = () => {
    for (const [p, entry] of dirs) {
      const now = Ed.host.files!.tree!.entry(p);
      if (now?.kind !== entry?.kind || now?.revision !== entry?.revision) staleStatus();
    }
    dirs.clear();
  };
  // Edwin's own state may lie in this repository. Another thread writes it, but only this one starts a write: with
  // none under way when a pass begins, none changes a directory within the pass.
  const writing = () => Ed.host.files?.stateWriting?.(r.root) ?? false;
  while (writing()) await statusTurn(r, 5);
  let deadline = performance.now() + 4;
  for (const path of paths) {
    if (performance.now() >= deadline) {
      verifyDirs();
      await statusTurn(r);
      while (writing()) await statusTurn(r, 5);
      deadline = performance.now() + 4;
    }
    const where = statusPlace(r, path, dirs);
    if (verify || places.has(path)) {
      if (!where || places.get(path)?.key !== where.key) staleStatus();
    } else places.set(path, where);
  }
  verifyDirs();
}

/* Porcelain has no cursor: read one bounded inventory. Diff contents,
   directory membership and entry identities are acquired only for issued files. */
async function collect(r: VcRepo, previous?: string | null): Promise<GitModel> {
  const held = previous && await Ed.worktreeIndexMatches(r, previous) ? previous : null;
  const before = held ? null : await Ed.worktreeIndexFileRevision(r);
  const [state, inventory] = await Promise.all([gitStatePaths(r, !held), readStatus(r)]);
  const path = state.length === seqNames.length + 2 ? state.pop()! : '';
  const indexRevision = held ?? await Ed.worktreeIndexRevision(r, { path, before });
  // The ordinary index was pinned before status started. A *new* split
  // base wasn't: take the inventory under the newly acquired joint receipt.
  const [st, seq] = await Promise.all([path && !held ? readStatus(r) : inventory, readSeq(r, false, state)]);
  return {
    ...st, indexRevision, head: null, merge: null, notes: { unstaged: null, staged: null },
    places: new Map(), untrackedPaths: [], stashes: [], unpulled: [], unpushed: [], recent: [], seq,
    todos: [], todoCount: 0, todoNote: null,
  };
}
function summaryReads(r: VcRepo, m: GitModel, reads: (() => Promise<void>)[]) {
  const upstream = m.upstream !== null && !m.gone, oid = m.oid;
  if (oid) reads.push(async () => {
    const head = await readLog(r, ['--max-count=' + (upstream ? 1 : RECENT), oid]);
    m.head = head[0] ?? null;
    if (!upstream) m.recent = head;
  });
  if (upstream) {
    reads.push(async () => { m.merge = (await readLog(r, ['--max-count=1', '@{upstream}']))[0] ?? null; });
    if (m.behind) reads.push(async () => { m.unpulled = await readLog(r, ['--max-count=' + AHEAD_MAX, 'HEAD..@{upstream}']); });
    if (oid && m.ahead) reads.push(async () => { m.unpushed = await readLog(r, ['--max-count=' + AHEAD_MAX, '@{upstream}..HEAD']); });
  }
  if (m.stashCount) reads.push(async () => { m.stashes = await readStashes(r); });
}

/* REV as the full hash of the commit it names, or null when it names none (`--verify --quiet` exits 1 then: an
   unknown name, an unborn HEAD). Any other failure is git refusing the repository or not running at all (exit 128:
   an unknown extension, dubious ownership, a corrupt HEAD), and is raised as one, not taken for an empty history.
   REV is given to git only after `--end-of-options`, as one argument, so what a user types never reaches git as a
   switch. */
async function resolve(r: VcRepo, rev: string, commit = true): Promise<string | null> {
  const x = await Vc.run(r, ['rev-parse', '--verify', '--quiet', '--end-of-options', commit ? rev + '^{commit}' : rev], { ...READ, lossy: true });
  if (x.code === 1 && !badRead(x)) return null;
  const hash = x.out.trim();
  if (x.code !== 0 || badRead(x) || !OID.test(hash)) failed(x, 'git rev-parse');
  return hash;
}

/* The log's pages: so many commits each. git is asked for one more, to know whether there are more. No --graph
   and no --topo-order: both walk the whole history before the first line comes. */
const PAGE = 256;
// --all enables traversal, so --no-walk must follow it. Identify HEAD by the
// source ref, not by output order. Later pages never consult live decorations.
async function logRefs(r: VcRepo): Promise<GitLogRefs> {
  const x = await Vc.run(r, ['log', '--single-worktree', '--decorate=short', '--source',
    '--format=%H%x00%S%x00%D', '--max-count=16385', 'HEAD', '--all', '--no-walk=unsorted', '--'], { ...READ, maxBytes: 2 << 20, lossy: true });
  const names = new Map<string, string>();
  if (x.code !== 0 && !badRead(x) && await resolve(r, 'HEAD') === null) return { tip: null, names };
  if (x.code !== 0 || badRead(x)) failed(x, 'git log');
  let tip: string | null = null, count = 0;
  for (const l of x.out.trimEnd().split('\n')) {
    const [oid, source, label] = l.split('\0');
    if (!OID.test(oid) || label === undefined) signal('process-error', 'Invalid Git decoration record');
    if (++count > 16384) signal('user-error', 'Too many Git decorations for a log snapshot');
    if (source === 'HEAD') tip = oid;
    if (label) names.set(oid, label);
  }
  if (!tip) signal('process-error', 'Missing HEAD in Git decoration snapshot');
  return { tip, names };
}
/* N commits of TIP's history (a full hash) past the first SKIP, newest first, in the shape the format fixes: the
   user's log.date, log.decorate and format.pretty do not count (--date and --format), nor log.showSignature (the
   runner's), and no signature is verified (no %G). Read lossily: they are only shown. */
async function readCommits(r: VcRepo, snapshot: GitLogRefs, skip: number, n: number): Promise<GitLogEntry[]> {
  if (!snapshot.tip) return [];
  const x = await Vc.run(r, ['log', '--no-color', '--no-decorate', '--encoding=UTF-8', '--date=short', '--format=%H%x00%h%x00%an%x00%ad%x00%s',
    '--skip=' + skip, '--max-count=' + n, snapshot.tip, '--'], { ...READ, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git log');
  return x.out.split('\n').filter(l => l).map(l => {
    const [oid, hash, author, date, ...subject] = l.split('\0');
    if (!OID.test(oid) || !/^[0-9a-f]+$/.test(hash) || !oid.startsWith(hash) || date === undefined)
      signal('process-error', 'Invalid commit record from git log');
    return { oid, hash, refs: snapshot.names.get(oid) ?? '', author, date, subject: subject.join(' ') };
  });
}

/* The commit OID (a full hash) as the revision buffer shows it: its header and message (lossily: shown only),
   then its diff against its first parent (a merge's too: git's combined diff is not one Edwin reads into hunks,
   and the user's log.diffMerges must not change what is shown), a root commit's against the empty tree. The diff
   is read lossily as well: no patch is built from it. */
async function readShow(r: VcRepo, oid: string): Promise<GitShow> {
  const [hx, diff] = await Promise.all([
    Vc.run(r, ['show', '--no-patch', '--no-color', '--encoding=UTF-8', '--date=iso-strict', '--format=%H%x00%P%x00%an <%ae>%x00%ad%x00%cn <%ce>%x00%cd%x00%D%x00%B', oid, '--'], { ...READ, lossy: true }),
    readDiff(r, ['show', '--format=', '--patch', '--root', '--diff-merges=first-parent'], [oid], true),
  ]);
  if (hx.code !== 0 || hx.truncated || hx.error) failed(hx, 'git show');
  const [h, parents, author, authorDate, committer, committerDate, refs, ...message] = hx.out.split('\0');
  return { oid: h, parents: parents ? parents.split(' ') : [], author, authorDate, committer, committerDate, refs, message: message.join('\0').replace(/\s+$/, ''), files: diff.files, note: diff.note };
}

/* ---------- drawing ---------- */
const FACES = ['', 'git-section', 'git-dim', 'git-branch', 'git-remote', 'git-hash', 'git-hunk', 'git-added', 'git-removed'];
const F = { SECTION: 1, DIM: 2, BRANCH: 3, REMOTE: 4, HASH: 5, HUNK: 6, ADDED: 7, REMOVED: 8 };
type Spans = [number, number, number][];
const folded = (v: GitView, id: string) => v.folds.get(id) ?? (v.kind === 'status' && v.display.folded.has(id));
const MARK = '…';

/* What a view's drawing adds lines and sections with. */
interface Drawer {
  line(key: string, text: string, spans?: Spans, extra?: GitExtra): void;
  /* A section under the current one: its heading, then BODY unless it is folded (the heading then ends in …). */
  section(key: string, heading: string, spans: Spans, hasBody: boolean, body: () => void, extra?: GitExtra): void;
}
/* The lines, rows and sections DRAW gives for view V. */
function drawing(v: GitView, draw: (d: Drawer) => void): { lines: string[]; rows: GitRow[]; top: GitSection } {
  const lines: string[] = [], rows: GitRow[] = [];
  const top: GitSection = { id: '', start: 0, end: 0, body: true, parent: null, children: [] };
  /* the sections drawn, and those whose children were all drawn (unfolded) */
  const seen = new Set<string>(), opened = new Set<string>(['']);
  let sec = top;
  draw({
    line(key, text, spans = [], extra = {}) { lines.push(text); rows.push({ id: sec.id + '\0' + key, sec, spans, ...extra }); },
    section(key, heading, spans, hasBody, body, extra = {}) {
      const s: GitSection = { id: sec.id + '\0' + key, start: lines.length, end: 0, body: hasBody, parent: sec, children: [] };
      sec.children.push(s);
      const fold = hasBody && folded(v, s.id);
      seen.add(s.id);
      if (hasBody && !fold) opened.add(s.id);
      const outer = sec;
      sec = s;
      lines.push(heading + (fold ? MARK : '')); rows.push({ id: s.id, sec: s, spans, ...extra });
      if (hasBody && !fold) body();
      sec = outer;
      s.end = lines.length;
    },
  });
  /* the last line is blank: drop it, so the text ends in one newline */
  if (lines.length && lines[lines.length - 1] === '') { lines.pop(); rows.pop(); }
  top.end = lines.length;
  /* Entries under a still-folded parent must be kept. */
  for (const id of v.folds.keys()) if (!seen.has(id) && opened.has(id.slice(0, id.lastIndexOf('\0')))) v.folds.delete(id);
  return { lines, rows, top };
}

/* Reuse an identity only for an exact, unambiguous match, independent of hunk offsets and array positions. */
const hunkIds = new WeakMap<VcDiffHunk, number>();
let nextHunkId = 0;
function keepHunks(was: StatusDisplay, now: StatusDisplay) {
  // Only previously issued hunk rows have identities. Do not compare the
  // hidden remainder of a repository on every new page or selected edit.
  const old = new Map<string, VcDiffFile>();
  for (const { fact } of was.lines) {
    const diff = fact.extra?.at?.file?.diff;
    if (diff?.hunks.some(h => hunkIds.has(h))) old.set(fact.parent + '\0' + fact.key, diff);
  }
  if (!old.size) return;
  const unique = (hs: VcDiffHunk[]) => {
    const by = new Map<string, VcDiffHunk | null>();
    for (const h of hs) {
      const key = h.lines.join('\n');
      by.set(key, by.has(key) ? null : h);
    }
    return by;
  };
  for (const { fact } of now.lines) {
    const diff = fact.extra?.at?.file?.diff;
    if (!diff) continue;
    const prior = old.get(fact.parent + '\0' + fact.key);
    if (!prior || prior === diff || prior.oldPath !== diff.oldPath || prior.newPath !== diff.newPath || prior.status !== diff.status
        || prior.oldMode !== diff.oldMode || prior.newMode !== diff.newMode) continue;
    const before = unique(prior.hunks);
    for (const [key, h] of unique(diff.hunks)) {
      const from = before.get(key), id = from && hunkIds.get(from);
      if (h && id) hunkIds.set(h, id);
    }
  }
}

/* A file's HUNKS under D's current section, each a section of its lines; RET on a line visits PATH at that line of
   the new side (a removed line where it was). AT, when given, says what s, u and x act on at a hunk or a line. */
function hunks(d: Drawer, path: string, hs: VcDiffHunk[], at?: (hunk: number, line?: number) => GitAt) {
  hs.forEach((h, k) => {
    let id = at ? hunkIds.get(h) : k;
    if (id === undefined) hunkIds.set(h, id = ++nextHunkId);
    d.section('h' + id, h.header, [[0, h.header.length, F.HUNK]], true, () => {
      let n = h.newStart;
      h.lines.forEach((l, j) => {
        const c = l[0];
        d.line('l' + j, l, [[0, l.length, c === '+' ? F.ADDED : c === '-' ? F.REMOVED : c === '\\' ? F.DIM : 0]], { visit: path ? { path, line: Math.max(1, n) } : undefined, at: at && at(k, j) });
        if (c === ' ' || c === '+') n++;
      });
    }, { visit: path ? { path, line: Math.max(1, h.newStart) } : undefined, at: at && at(k) });
  });
}
/* A file's heading: its label padded, then its name (`old -> new` for a rename or copy). */
function fileHeading(label: string, path: string, orig: string | null): { text: string; spans: Spans } {
  const name = pathPair(path, orig), lab = label ? label.padEnd(label.length < 11 ? 11 : label.length + 1) : '';
  return { text: lab + name, spans: lab ? [[0, label.length, F.DIM]] : [] };
}

/* A commit as a line or a message names it: its short hash and subject. */
const commitText = (c: GitCommit) => (c.subject ? `${c.hash} ${shown(c.subject)}` : c.hash);
/* The status buffer's line for what S is in the middle of. */
function seqText(s: GitSeq): string {
  const at = s.current ? ' ' + commitText(s.current) : '';
  switch (s.op) {
    case 'merge': return `Merging${at}`;
    case 'cherry-pick': return at ? `Cherry-picking${at}` : 'Cherry-picking, stopped between two commits';
    case 'revert': return at ? `Reverting${at}` : 'Reverting, stopped between two commits';
    case 'am': return `Applying patches with git am (${s.step} of ${s.of})`;
    case 'rebase': return `Rebasing ${s.branch !== null ? shown(s.branch) : 'a detached HEAD'} onto ${s.onto ? commitText(s.onto) : '?'}, `
      + (at ? `stopped at${at} (${s.step} of ${s.of})` : `stopped after ${s.step} of ${s.of}`);
  }
}

/* A stream record carries facts for one status line. The key, parent and
   action never come back from Scheme. A formatter can insert punctuation,
   padding and faces, but cannot omit, replace, reorder or invent a field. */
type StatusCell = string | number;
interface StatusFact { parent: string; key: string; kind: string; cells: StatusCell[]; extra?: GitExtra; group?: boolean }
interface StatusLine { fact: StatusFact; text: string; spans: Spans }
interface StatusDisplay { lines: StatusLine[]; folded: Set<string>; loaded: number; more: boolean }
interface StatusPage { model: GitModel; display: StatusDisplay; verify(fork: VcRepo): Promise<void> }
interface SelectedStatus { model: GitModel; retained: Map<GitFile, StatusLine>; loaded: number; verify(repo: VcRepo): Promise<void> }
const PARTS: GitPart[] = ['untracked', 'unmerged', 'unstaged', 'staged'];
const PART_NAMES: Record<GitPart, string> = { untracked: 'Untracked files', unmerged: 'Unmerged paths', unstaged: 'Unstaged changes', staged: 'Staged changes' };
const FILE_PAGE = 64, STATUS_LIMIT = 8192, LINE_LIMIT = 8192;
function drawStatus(v: GitStatus, d: Drawer) {
  const ls = v.display.lines;
  function one(l: StatusLine) {
    const f = l.fact, at = f.extra?.at;
    if (at?.file) {
      const file = at.file, hs = file.diff?.hunks ?? [];
      d.section(f.key, l.text, l.spans, hs.length > 0, () => hunks(d, file.path, hs,
        (hunk, line) => ({ part: at.part, file, hunk, line })), f.extra);
    } else d.line(f.key, l.text, l.spans, f.extra);
  }
  for (let i = 0; i < ls.length;) {
    const l = ls[i++], f = l.fact;
    if (!f.group) { one(l); continue; }
    const start = i;
    while (i < ls.length && ls[i].fact.parent === f.key) i++;
    const end = i;
    d.section(f.key, l.text, l.spans, start < end, () => {
      for (let k = start; k < end; k++) one(ls[k]);
    }, f.extra);
  }
}

/* The log buffer's lines: a heading, a line per commit (its short hash, the refs at it, its subject, then its
   author and date), and a last line that says whether more can be read. */
type HistoryLine = Drawer['line'];
function logEntry(line: HistoryLine, c: GitLogEntry, s: EdHistoryLayout) {
  const refs = c.refs ? s.open + shown(c.refs) + s.close : '', at = c.hash.length + s.gap.length;
  const tail = shown(c.author) + s.gap + c.date;
  const text = c.hash + s.gap + (refs && refs + s.gap) + shown(c.subject) + s.tail + tail;
  const spans: Spans = [[0, c.hash.length, s.hash], [text.length - tail.length, text.length, s.dim]];
  if (refs) spans.splice(1, 0, [at, at + refs.length, s.ref]);
  line(c.oid, text, spans, { commit: c.oid, show: c.oid });
}
function logHeading(line: HistoryLine, repo: VcRepo, empty: boolean) {
  const heading = empty ? 'No commit yet' : `Commits in ${shown(repo.root)}`;
  line('heading', heading, [[0, heading.length, F.SECTION]]);
}
function logTail(line: HistoryLine, g: Pick<GitLog, 'note' | 'reading' | 'more'>) {
  const tail = (key: string, text: string, extra?: GitExtra) => line(key, text, [[0, text.length, F.DIM]], extra);
  if (g.note) tail('note', `(${g.note})`);
  if (g.reading) tail('reading', g.reading === 'next' ? `(reading the next ${PAGE}…)` : '(reading…)');
  else if (g.more) tail('more', `(more: + or RET here reads the next ${PAGE})`, { more: true });
}
function drawLog(v: GitLogView, d: Drawer) {
  const g = v.log;
  logHeading(d.line, v.repo, !g.refs?.tip && !g.reading && !g.note);
  for (const c of g.commits) logEntry(d.line, c, g.layout!);
  logTail(d.line, g);
}

/* The revision buffer's lines: the commit's header, its message indented, then its diff, a section per file. The
   header's values start at column COL, one past its longest label, `Committer:`. */
const COL = 11;
function drawShow(v: GitShowView, d: Drawer) {
  const s = v.show, lab = (l: string) => l.padEnd(COL), dim = (n: number): [number, number, number] => [0, n, F.DIM];
  d.line('commit', `${lab('Commit:')}${s.oid}`, [dim(7), [COL, COL + s.oid.length, F.HASH]]);
  s.parents.forEach((p, k) => { const l = k ? '' : s.parents.length > 1 ? 'Parents:' : 'Parent:'; d.line('parent' + k, `${lab(l)}${p}`, [dim(l.length), [COL, COL + p.length, F.HASH]], { show: p }); });
  if (s.refs) d.line('refs', `${lab('Refs:')}${shown(s.refs)}`, [dim(5), [COL, COL + shown(s.refs).length, F.BRANCH]]);
  d.line('author', `${lab('Author:')}${shown(s.author)} ${s.authorDate}`, [dim(7)]);
  if (s.committer !== s.author || s.committerDate !== s.authorDate) d.line('committer', `${lab('Committer:')}${shown(s.committer)} ${s.committerDate}`, [dim(10)]);
  d.line('end:head', '');
  if (s.message) {   // an empty message (--allow-empty-message) draws no lines of its own: one blank line parts the header from the diff
    s.message.split('\n').forEach((l, k) => { const t = l ? '    ' + shown(l) : ''; d.line('m' + k, t, k ? [] : [[0, t.length, F.SECTION]]); });
    d.line('end:message', '');
  }
  if (s.note) d.line('note', `(${s.note})`, [[0, s.note.length + 2, F.DIM]]);
  const LABEL: Record<VcDiffStatus, string> = { modified: 'modified', added: 'new file', deleted: 'deleted', renamed: 'renamed', copied: 'copied', unmerged: 'unmerged' };
  for (const f of s.files) {
    const path = (f.newPath ?? f.oldPath)!, orig = f.status === 'renamed' || f.status === 'copied' ? f.oldPath : null;
    const lab = LABEL[f.status] + (f.binary ? ' (binary)' : f.oldMode && f.newMode && f.oldMode !== f.newMode ? ` (${f.oldMode} -> ${f.newMode})` : '');
    const { text, spans } = fileHeading(lab, path, orig);
    const lossy = f.notUtf8 || path.includes('�');
    d.section(lossy ? `lossy:${f.header[0]}` : 'f:' + path, text, spans, f.hunks.length > 0, () => hunks(d, lossy ? '' : path, f.hunks),
      { visit: lossy ? undefined : { path, line: 1 }, revisionFile: f });
  }
}

/* The buffer's lines and rows for view V. */
const build = (v: GitView) => drawing(v, d => (v.kind === 'status' ? drawStatus(v, d) : v.kind === 'log' ? drawLog(v, d) : v.kind === 'ext' ? v.ext.draw(v.model, v.repo, d)
  : v.kind === 'blame' ? drawBlame(v, d) : drawShow(v, d)));

/* The row of point's line in B, and how far into the line point is. */
function here(b: EdBuffer, checked = true): { row: GitRow | undefined; col: number; line: number } {
  if (checked) checkedDisplay(b);
  const v = viewOf(b), line = lineNoB(b, b.pt), row = v.rows[line - 1];
  if (checked && (v.kind === 'log' || v.kind === 'blame')) checkHistoryRow(b, v, line, row);
  return { row, col: b.pt - lineStartB(b, line), line };
}
/* Draw B from its model again, point on the row it was on (or the nearest section around it that is still
   shown, or the same line). */
function draw(b: EdBuffer, at: string | null = null) {
  const v = viewOf(b), was = here(b, false), id = at ?? (was.row ? was.row.id : null);
  const { lines, rows, top } = build(v);
  v.rows = rows; v.top = top;
  const saved = E.inhibitModHooks;
  E.inhibitModHooks = true; // A hook must not move text underneath a newly issued action.
  try { b.text = lines.join('\n') + '\n'; } finally { E.inhibitModHooks = saved; }
  ownedViews.get(b)!.version = b.ver;
  b.modified = false; Ed.clearUndo(b);
  let k = id === null ? -1 : rows.findIndex(r => r.id === id);
  if (k < 0 && at === null && was.row && (was.row.at?.hunk !== undefined || was.row.stash)) {
    /* A vanished item must not turn into another hunk, stash, or the actionable file/part heading. */
    const spacer = `\0end:${was.row.at?.part ?? 'stashes'}`;
    k = rows.findIndex(r => r.id === spacer);
    if (k < 0) k = rows.findIndex((r, j) => lines[j] === '' && !r.at && !r.stash);
    if (k < 0) k = rows.length;   // the empty line after the final newline
    if (EvilCore.stateOf(b) === 'visual') EvilCore.setState(b, 'motion');
  } else if (k < 0 && id !== null) {
    for (let p = id; p.includes('\0') && k < 0;) {
      p = p.slice(0, p.lastIndexOf('\0'));
      k = rows.findIndex(r => r.id === p);
    }
  }
  const line = k >= 0 ? k + 1 : Math.min(was.line, rows.length);
  b.pt = Math.min(lineStartB(b, line) + (k >= 0 && was.row && rows[k]?.id === was.row.id ? was.col : 0), Ed.eol(b.rope, lineStartB(b, line)));
}

/* ---------- the buffer ---------- */
function deferStatusRefresh(v: GitStatus) {
  if (!v.opening) return false;
  v.opening.refreshNeeded = true;
  return true;
}
/* Read B's repository again and draw it. A refresh started later wins, except
   that a hidden refresh must not supersede an explicit status open. */
async function refresh(b: EdBuffer) {
  const v = viewOf(b);
  if (v.kind === 'log' || v.kind === 'blame') { refreshHistory(b); return; }
  if (v.kind === 'status' && deferStatusRefresh(v)) return;
  const seq = ++v.seq;
  if (v.kind === 'status') {
    await refreshStatus(b, v, seq);
    return;
  } else if (v.kind === 'ext') {
    const m = await v.ext.read(v.repo, v.model);
    if (seq !== v.seq || !E.buffers.includes(b)) return;
    v.model = m;
  } else {
    const s = await readShow(v.repo, v.show.oid);
    if (seq !== v.seq || !E.buffers.includes(b)) return;
    v.show = s;
  }
  draw(b); Ed.scheduleRender();
}

/* The directory a status is asked from: a git buffer's repository, else the buffer's directory (a grep's). */
function directoryOf(b: EdBuffer): string | null {
  if (b.gitView) return viewOf(b).repo.root;
  return Ed.compile.directory(b);
}

function freshViewBuffer(name: string, check?: () => void) {
  const b = Ed.freshBuffer(name);
  check?.(); // generate-new-buffer-name is a Scheme customization point.
  Ed.registerBuffer(b);
  return b;
}

/* The buffer of KIND for repository R: the one open, else a new one named `*git-NAME: REPO*` (with <2> when that
   name is taken), in MODE, read-only and in Motion state, its view what MAKE gives. */
function viewBuffer(r: VcRepo, kind: GitView['kind'], mode: string, make: () => GitView, check?: () => void): EdBuffer {
  let b = buffersOf(r, kind)[0];
  if (b) { viewOf(b); return b; }
  const name = `*git-${kind === 'show' ? 'revision' : kind}: ${repoName(r)}*`;
  b = freshViewBuffer(name, check);
  b.mode = mode; b.readOnly = true; b.evilState = 'motion';
  ownView(b, make());
  Ed.retainWorktreeRepo(b, r);
  b.pt = 0;
  return b;
}
const newView = (r: VcRepo) => ({ repo: r, folds: new Map<string, boolean>(), rows: [] as GitRow[], top: null as unknown as GitSection, seq: 0 });

/* Collect only newly requested file witnesses. An unreadable path has no write
   witness; the display can still show it. Never feed a lossy name to Git. */
async function fileRead(r: VcRepo, m: GitModel, part: GitPart, files: GitFile[], verifyNow: boolean) {
  const safe = files.filter(f => !displayOnlyPath(f.path) && !(f.orig && displayOnlyPath(f.orig)));
  if (!safe.length) return;
  await statusPlaces(r, filePaths(safe), m.places);
  return async () => {
    const dirs = part === 'untracked' && safe.some(f => f.path.endsWith('/'));
    if (part === 'unstaged' || part === 'staged') {
      const diff = await readDiff(r, part === 'staged' ? ['diff', '--cached'] : ['diff'], [], false, pathspecs(safe, true));
      attachDiffs(safe, diff.files);
      if (diff.note) m.notes[part] = diff.note;
    } else if (part === 'untracked') {
      const untracked = dirs ? await matchedPaths(r, pathspecs(safe, true), false) : safe.map(f => f.path);
      if (untracked === null) m.untrackedPaths = null;
      else if (m.untrackedPaths) {
        if (m.untrackedPaths.length + untracked.length > STATUS_LIMIT) signal('user-error', 'Too many untracked paths for the status display');
        for (const p of untracked) m.untrackedPaths.push(p);
        if (dirs) await statusPlaces(r, untracked, m.places);
      }
    }
    if (verifyNow) await statusPlaces(r, filePaths(safe), m.places, true);
  };
}

/* Bound argv independently of the Scheme layout chunk, including both names
   of renames. Do not send an entire repository to Git for one literal row. */
function fileBatchEnd(files: GitFile[], start: number, end: number) {
  let k = start, chars = 0;
  for (; k < end; k++) {
    const f = files[k];
    chars += f.path.length + (f.orig?.length ?? 0) + 32;
    if (chars > 24000 && k > start) break;
  }
  return k;
}

async function collectTodos(r: VcRepo, m: GitModel, display: boolean) {
  const todo = await readTodos(r);
  m.todos = todo.todos; m.todoCount = todo.count; m.todoNote = todo.note;
  if (display && todo.todos.length) {
    const paths = new Set<string>();
    for (const t of todo.todos) if (!displayOnlyPath(t.path) && !m.places.has(t.path)) paths.add(t.path);
    await statusPlaces(r, paths, m.places);
  }
}

async function checkStatusSnapshot(r: VcRepo, model: GitModel) {
  if (!model.indexRevision || model.untrackedPaths === null) signal('user-error', 'Stale Git status snapshot');
  const [inventory, ref] = await Promise.all([porcelain(r), statusRef(r)]);
  if (ref !== model.ref) signal('user-error', 'Stale Git status snapshot');
  if (model.inventory !== null) {
    if (inventory !== model.inventory) signal('user-error', 'Stale Git status snapshot');
  } else {
    // A prior selected-hunk update changed just its path records, without a
    // repository-wide read. Compare those and the inherited records on '+'.
    const live = await parseStatus(r, inventory, ref);
    if (live.headers !== model.headers || PARTS.some(k => live[k].length !== model[k].length ||
        live[k].some((f, i) => f.record !== model[k][i].record))) signal('user-error', 'Stale Git status snapshot');
  }
  // Includes previously issued pages, rename sources, children of untracked
  // directories and TODO targets. Never acquire a replacement receipt here.
  await statusPlaces(r, model.places.keys(), model.places, true);
  if (!await Ed.worktreeIndexMatches(r, model.indexRevision)) signal('user-error', 'Stale Git status snapshot');
}

function statusReader(r: VcRepo, old: GitStatus | undefined, more: boolean, mode: 'cursor' | 'display' | 'publish', check: () => void, selected?: SelectedStatus) {
  const display = mode !== 'cursor';
  let m: GitModel, loaded = 0, pending = false, done = false, budget = 1, bytes = 0, patchBytes = 0;
  const issued: { fact: StatusFact; id: string; nonce: SchemeSym; slot: number; index: string | false }[] = [];
  const lines: StatusLine[] = [], defaults = new Set<string>();
  const retained = selected?.retained ?? new Map<GitFile, StatusLine>();
  if (more) for (const line of old!.display.lines) {
    const file = line.fact.extra?.at?.file;
    if (file) retained.set(file, line);
  }
  const bad = (): never => signal('user-error', 'Stale or invalid Git status presentation');
  const fact = (parent: string, key: string, kind: string, cells: StatusCell[], extra?: GitExtra, group?: boolean): StatusFact =>
    ({ parent, key, kind, cells, extra, group });
  const space = (parent: string) => fact('', 'end:' + parent, 'space', []);
  const heading = (key: string, title: string, count: number, extra?: GitExtra) => fact('', key, 'section', [title, count], extra, true);
  const header = (branch: string | null, oid: string | null, head: GitCommit | null) => {
    const detached = branch === null && !!oid, who = detached ? head?.hash ?? oid!.slice(0, 7) : shown(branch || '');
    return fact('', 'head', detached ? 'detached' : 'branch', ['Head:', who, oid ? shown(head?.subject ?? '') : '(no commit yet)'], { show: oid ?? undefined });
  };
  let first: { ref: string | null; oid: string | null } | undefined;
  async function* records(): AsyncGenerator<StatusFact> {
    check();
    // A caller asking just for the header need not even open the index,
    // inspect untracked directories, or enumerate history/stashes/TODOs.
    // If it resumes, bind that first row to the ensuing inventory's HEAD.
    if (!more && !selected && budget === 1) {
      const [ref, oid] = await Promise.all([statusRef(r), resolve(r, 'HEAD')]);
      first = { ref, oid };
      yield header(ref === null ? null : statusText(ref.replace(/^refs\/heads\//, '')), oid, oid ? (await readLog(r, ['--max-count=1', oid]))[0] : null);
      check();
    }
    if (selected) m = selected.model;
    else if (more) {
      const prior = old!.model;
      // Do not start looking up more paths against a replaced index or HEAD.
      // The display-owned check still verifies the full inventory afterwards.
      const [same, oid] = await Promise.all([Ed.worktreeIndexMatches(r, prior.indexRevision), resolve(r, 'HEAD')]);
      if (!same || oid !== prior.oid) return bad();
      m = { ...prior, places: new Map(prior.places), untrackedPaths: prior.untrackedPaths?.slice() ?? null, notes: { ...prior.notes } };
    } else {
      m = await collect(r, old?.model.indexRevision);
      if (first && (first.ref !== m.ref || first.oid !== m.oid)) bad();
    }
    check();
    const total = PARTS.reduce((a, k) => a + m[k].length, 0);
    const from = more ? old!.display.loaded : 0;
    loaded = Math.min(total, selected?.loaded ?? (more ? from + FILE_PAGE : Math.max(FILE_PAGE, old?.display.loaded ?? 0)));
    if (loaded > STATUS_LIMIT) signal('user-error', 'Too many files for the Git status display');
    pending = loaded < total;
    const prepared = new Map<GitPart, number>();
    const batch = (part: GitPart, k: number, end: number) => {
      if (more && m[part] === old!.model[part]) m[part] = m[part].slice();
      const files = m[part].slice(k, end);
      if (more) for (let j = 0; j < files.length; j++) m[part][k + j] = files[j] = { ...files[j], diff: null };
      return fileRead(r, m, part, files, mode !== 'publish');
    };
    if (!selected) {
      // Display requests exhaust their issued files. Acquire the witnesses
      // before launching the independent children in the same checked turn.
      // Plain cursors enrich only the rows actually pulled.
      const reads: (() => Promise<void>)[] = [];
      if (display) {
        for (let i = 0, pos = 0, left = 256; i < PARTS.length && pos < loaded && left; i++) {
          const part = PARTS[i], all = m[part], k = Math.max(0, from - pos);
          const end = fileBatchEnd(all, k, Math.min(all.length, loaded - pos, k + left));
          pos += all.length;
          if (end <= k) continue;
          const run = await batch(part, k, end);
          if (run) reads.push(run);
          prepared.set(part, end); left -= end - k;
        }
      }
      if (!more) summaryReads(r, m, reads);
      if (display && !pending) reads.push(() => collectTodos(r, m, true));
      for (let k = 0; k < reads.length; k += 4) {
        check();
        await Promise.all(reads.slice(k, k + 4).map(run => run()));
      }
      check();
    }
    if (!first) yield header(m.branch, m.oid, m.head);
    if (m.upstream !== null) yield fact('', 'merge', m.gone ? 'gone' : 'upstream',
      ['Merge:', shown(m.upstream), m.gone ? '(gone)' : shown(m.merge?.subject ?? '')], { show: m.merge?.oid });
    if (m.seq) {
      const text = seqText(m.seq), at = text.search(/[ ,]|$/);
      yield fact('', 'seq', 'operation', [text.slice(0, at), text.slice(at)], { show: m.seq.current?.oid });
    }
    yield space('head');
    if (m.seq?.todo.length) {
      yield heading('todo', 'To ' + m.seq.op, m.seq.todo.length);
      for (const [k, t] of m.seq.todo.entries()) {
        const n = t.text.indexOf(' ') + 1, end = n + Math.min(7, t.oid?.length ?? 0);
        yield fact('todo', 't' + k, 'step', [t.text.slice(0, n), t.text.slice(n, end), t.text.slice(end)], { show: t.oid ?? undefined });
      }
      yield space('todo');
    }
    let start = 0;
    for (const part of PARTS) {
      const all = m[part], n = Math.min(all.length, Math.max(0, loaded - start));
      const skip = Math.min(n, Math.max(0, from - start));
      start += all.length;
      if (!n) continue;
      // A section heading never authorizes a batch containing undisplayed files.
      yield heading(part, PART_NAMES[part], all.length, n === all.length ? { at: { part, file: null } } : undefined);
      let note = '';
      for (let k = 0; k < n;) {
        const pre = prepared.get(part) ?? 0;
        const next = k < skip ? skip : k < pre ? pre : fileBatchEnd(m[part], k, Math.min(n, k + (display ? 256 : budget)));
        if (!selected && k >= skip && k >= pre) {
          check(); await (await batch(part, k, next))?.(); check();
        }
        if ((part === 'unstaged' || part === 'staged') && m.notes[part] && !note) {
          note = m.notes[part]!;
          yield fact(part, 'note', 'note', [note]);
        }
        for (let i = k; i < next; i++) {
          const f = m[part][i];
          if (f.diff) {
            patchBytes += f.diff.text.length;
            if (patchBytes > MAX_BYTES || !retained.has(f) && f.diff.hunks.some(h => h.header.length > LINE_LIMIT || h.lines.some(l => l.length > LINE_LIMIT)))
              signal('user-error', 'Git status patch exceeds the display limit');
          }
          const prior = retained.get(f);
          if (prior) { yield prior.fact; continue; }
          const label = pathLabel(f.path), visit = displayOnlyPath(f.path) || f.orig && displayOnlyPath(f.orig) ? undefined : { path: f.path, line: 1 };
          yield fact(part, 'f:' + label, 'file', f.orig === null ? [f.label, label] : [f.label, pathLabel(f.orig), ' -> ', label],
            { at: { file: f, part }, visit });
        }
        k = next;
      }
      yield space(part);
    }
    if (pending) {
      yield fact('', 'more-files', 'note', [`more files: + or RET here reads the next ${FILE_PAGE}`], { more: true });
      yield space('more-files');
    }
    if (m.stashes.length) {
      yield fact('', 'stashes', 'stash-section', ['Stashes', m.stashes.length], undefined, true);
      const seen = new Set<string>(), duplicates = new Set<string>();
      for (const c of m.stashes) { if (seen.has(c.oid)) duplicates.add(c.oid); seen.add(c.oid); }
      for (const c of m.stashes) yield fact('stashes', duplicates.has(c.oid) ? `duplicate:${old?.seq ?? 0}:${c.name}` : c.oid,
        'commit', [c.name, shown(c.subject)], { show: c.oid, stash: c });
      yield space('stashes');
    }
    for (const k of ['unpulled', 'unpushed', 'recent'] as const) {
      const list = m[k];
      if (!list.length) continue;
      const count = k === 'unpulled' ? m.behind : m.ahead;
      yield k === 'recent' ? fact('', k, 'title', ['Recent commits'], undefined, true)
        : heading(k, (k === 'unpulled' ? 'Unpulled from ' : 'Unpushed to ') + shown(m.upstream!), count);
      for (const c of list) yield fact(k, c.oid, 'commit', [c.hash, shown(c.subject)], { commit: k === 'unpulled' ? undefined : c.oid, show: c.oid });
      if (k !== 'recent' && count > list.length) yield fact(k, 'more', 'remaining', [count - list.length, 'more']);
      yield space(k);
    }
    // grep walks the tracked tree. Defer it until the last file page rather
    // than charging a user inspecting just the first one for that work.
    if (!pending) {
      check();
      if (!selected && !display) await collectTodos(r, m, false);
      if (m.todoNote) { yield fact('', 'todos', 'unavailable', ['TODOs', m.todoNote]); yield space('todos'); }
      else if (m.todoCount) {
        yield heading('todos', 'TODOs', m.todoCount);
        for (const t of m.todos) {
          const visit = displayOnlyPath(t.path) ? undefined : { path: t.path, line: t.line }, label = pathLabel(t.path);
          if (visit && !selected && !display && !m.places.has(t.path)) m.places.set(t.path, statusPlace(r, t.path));
          yield fact('todos', `L${t.line}:${label}`, 'mark', [t.keyword, label, t.line, shown(t.text)], { visit });
        }
        if (m.todoCount > m.todos.length) yield fact('todos', 'more', 'remaining', [m.todoCount - m.todos.length, 'more']);
        yield space('todos');
      }
    }
    if (selected) await selected.verify(r);
    else if (mode !== 'publish') await checkStatusSnapshot(r, m);
    check();
  }
  const gen = records();
  async function read(limit: number, ms: number) {
    const rows: EdViewRow[] = [], end = performance.now() + ms;
    budget = Math.min(FILE_PAGE, limit);
    while (rows.length < limit) {
      const got = await gen.next();
      if (got.done) { done = true; break; }
      const f = got.value, id = f.parent + '\0' + f.key, size = id.length + f.cells.reduce<number>((n, c) => n + String(c).length, 0);
      if (size > LINE_LIMIT || (bytes += size) > 2 * 1024 * 1024 || lines.length >= STATUS_LIMIT + 4096)
        signal('user-error', 'Git status records exceed the display limit');
      // On + only *new* files cross the Scheme boundary. Previous lines and
      // actions are reused together from this exact buffer's verified model.
      const file = f.extra?.at?.file, prior = file && retained.get(file);
      if (prior) {
        lines.push(prior);
        if (old!.display.folded.has('\0' + id)) defaults.add('\0' + id);
      } else {
        const nonce = L.S.gensym('status-row'), index = m?.indexRevision ?? false;
        issued.push({ fact: f, id, nonce, slot: lines.length++, index });
        rows.push([id, [m?.oid ?? first?.oid ?? false, index, nonce], [intern(f.kind), ...f.cells]]);
      }
      if (performance.now() >= end) break;
    }
    return { rows, done };
  }
  function finish(plans: SchemeValue) {
    if (!done || !Array.isArray(plans) || plans.length !== issued.length) return bad();
    for (let k = 0; k < issued.length; k++) {
      const { id, fact, nonce, slot, index } = issued[k], p = plans[k];
      if (!Array.isArray(p) || p.length !== 4 || p[0] !== id || !Array.isArray(p[1]) || p[1].length !== 3 ||
          p[1][0] !== (m.oid ?? false) || p[1][1] !== index || p[1][2] !== nonce ||
          !Array.isArray(p[2]) || p[2].length !== 2 * fact.cells.length + 1 || typeof p[3] !== 'boolean') return bad();
      if (p[3] && (fact.group || fact.extra?.at?.file)) defaults.add((fact.parent ? '\0' : '') + id);
      let text = '';
      const spans: Spans = [];
      for (let j = 0; j < p[2].length; j++) {
        let s: string, f: SchemeValue;
        const x = p[2][j];
        if (j % 2) { s = String(fact.cells[(j - 1) / 2]); f = x; }
        else {
          if (!Array.isArray(x) || x.length !== 2 || typeof x[0] !== 'string' || x[0].length > 20 || /[^ ():]/.test(x[0])) return bad();
          [s, f] = x as [string, SchemeValue];
        }
        if (typeof f !== 'number' || !Number.isInteger(f) || f < 0 || f >= FACES.length) return bad();
        if (f && s) spans.push([text.length, text.length + s.length, f]);
        text += s;
      }
      // Punctuation must not turn a file into a different legal filename
      // (e.g. "x" into "(x)" or " x"). Use the same canonical spelling as
      // the revision view, without trusting a supplied path or field offset.
      const file = fact.extra?.at?.file;
      if (file && text !== fileHeading(file.label, file.path, file.orig).text) return bad();
      if (fact.kind === 'commit' && text !== fact.cells.join(' ')) return bad();
      if (fact.kind === 'mark') {
        const [tag, path, n, tail] = fact.cells;
        if (text !== `${String(tag).padEnd(6)}${path}:${n}${tail ? ' ' + tail : ''}`) return bad();
      }
      lines[slot] = { fact, text, spans };
    }
    return { model: m, display: { lines, folded: defaults, loaded, more: pending },
      verify: async (fork: VcRepo) => {
        if (!selected) return checkStatusSnapshot(fork, m);
        await selected.verify(fork);
        await statusPlaces(fork, m.places.keys(), m.places, true);
      } };
  }
  return { read, finish, close() { void gen.return(undefined); issued.length = 0; } };
}

function installStatus(r: VcRepo, page: StatusPage, existing?: EdBuffer, check?: () => void, append = false, frame?: EdFrameState) {
  const b = existing ?? viewBuffer(r, 'status', 'git-status-mode', () => ({ ...newView(r), kind: 'status', model: page.model, display: page.display }), check);
  const v = statusOf(b);
  if (existing) {
    if (!append) keepHunks(v.display, page.display);
    if (EvilCore.stateOf(b) === 'visual') EvilCore.setState(b, 'motion');
    check?.();
  }
  // The old rows (and their old guard) remained in place through state-change
  // hooks. Switch guards before exposing any new row or invoking a draw hook.
  verifyDisplay(b, r, page.verify, frame);
  if (existing) {
    v.model = page.model; v.display = page.display;
    v.repo = r; ownView(b, v);
  }
  Ed.retainWorktreeRepo(b, r);
  draw(b); Ed.scheduleRender();
  return b;
}

(Ed.worktreeProviders ??= {})['git:status'] = (ctx, filter) => {
  const more = Array.isArray(filter) && filter.length === 1 && filter[0] === intern('more');
  const display = more || Array.isArray(filter) && filter.length === 1 && filter[0] === intern('display');
  if (!display && filter !== false) return signal('user-error', 'Unknown Git status filter');
  const r = ctx.repo, b = buffersOf(r, 'status')[0], old = b && statusOf(b);
  if (more && (!old || b !== ctx.origin || !old.display.more)) return signal('user-error', 'No more status files here');
  if (more) checkedDisplay(b);
  if (old) Ed.checkWorktreeRepo(old.repo);
  const seq = old ? ++old.seq : 0, ver = b?.ver;
  const opening = b && old && display && !more && ctx.request
    ? { buffer: b, view: old, refreshNeeded: old.opening?.refreshNeeded ?? false } : undefined;
  if (opening) opening.view.opening = opening;
  let closed = false, published = false;
  const check = () => {
    ctx.check();
    if (closed || published || (old ? !E.buffers.includes(b) || old.seq !== seq || ver !== b.ver || viewOf(b) !== old : buffersOf(r, 'status').length !== 0))
      signal('user-error', 'Stale Git status snapshot');
  };
  const src = statusReader(r, old, more, !display ? 'cursor' : ctx.request ? 'publish' : 'display', check);
  return { requireExhausted: true, read: src.read, close() {
      closed = true; src.close();
      if (!opening || opening.view.opening !== opening) return;
      const { buffer, view } = opening;
      delete view.opening;
      if (!opening.refreshNeeded) return;
      // The explicit open replaces a redundant refresh once it has verified
      // the new display. If it could not, still run the completion refresh.
      const refreshIfCurrent = () => {
        const o = ownedViews.get(buffer);
        if (view.seq === seq && o?.view === view && ownsView(buffer, o))
          return refresh(buffer).catch(Ed.reportError);
      };
      if (published) void Ed.vcDisplayCheck(buffer)?.catch(refreshIfCurrent);
      else void refreshIfCurrent();
    },
    publish(...args) {
      if (!ctx.request) return signal('user-error', 'Git status publication needs a command request');
      check();
      if (args.length !== 1) return signal('wrong-number-of-arguments', 'Git status publication');
      const page = src.finish(args[0]);
      const report = installStatus(r, page, b, check, more, ctx.frame);
      published = true;
      Ed.setWindowBuffer(report);
      if (statusOf(report).model !== page.model) signal('user-error', 'Stale Git status publication');
      return report;
    } };
};

/* Native operations may refresh a hidden status without selecting it. Pull
   the same records and ask the same Scheme formatter; no hidden-buffer origin
   or grant is exported. A superseded or killed buffer is left alone. */
async function refreshStatus(b: EdBuffer, v: GitStatus, seq: number, selected?: SelectedStatus) {
  const ver = b.ver, live = () => E.buffers.includes(b) && v.seq === seq && b.ver === ver;
  const check = () => { if (!live() || viewOf(b) !== v) signal('user-error', 'Stale Git status refresh'); Ed.checkWorktreeRepo(v.repo); };
  const src = statusReader(v.repo, v, false, 'display', check, selected), plans: SchemeValue[] = [];
  try {
    for (;;) {
      const page = await src.read(16, 4);
      if (!live()) return;
      for (const row of page.rows) plans.push(L.call('worktree--status-layout', [row]));
      if (page.done) break;
      await statusTurn(v.repo);
    }
    check(); installStatus(v.repo, src.finish(plans), b, check);
  } catch (e) { if (live()) throw e; }
  finally { src.close(); }
}

L.D('%worktree-refresh-other', '', 'Refresh the current native revision or external view.', () => {
  const b = cur(), v = viewOf(b);
  if (v.kind !== 'show' && v.kind !== 'ext') return signal('user-error', 'Not a revision view');
  return refresh(b).then(() => false);
});

/* The section commands (TAB, C-j, C-k, g j, g k) are Scheme (scm/worktree-status.scm) over these two. A token
   names one drawing of one buffer; a section is its index in the drawing, in the order the headings are drawn. No
   section's key (a path) is given, no Git runs, and only the view's own folds change. */
class SectionsToken { __print() { return '#<git-sections>'; } }
const sectionTokens = new WeakMap<EdBuffer, { version: number; token: SectionsToken }>();
function sectionsOf(v: GitView): GitSection[] {
  const all: GitSection[] = [];
  const walk = (s: GitSection) => { for (const c of s.children) { all.push(c); walk(c); } };
  if (v.top) walk(v.top);
  return all;
}
L.D('%git-sections', '', 'The sections of the Git or jj view in the current buffer as #(TOKEN LINE AT SECTIONS): TOKEN names this drawing, LINE is point\'s line from 0, AT the index of the innermost section point\'s line is in (#f: none), and SECTIONS, in the order their headings are drawn, #(START END PARENT BODY? FOLDED? POSITION): the heading\'s line and the line past the section, from 0, the parent\'s index (#f: none), whether it has a body to fold, whether it is folded, and the heading\'s position.', (args: SchemeValue[]) => {
  if (args.length) return signal('wrong-number-of-arguments', '%git-sections', args.length);
  const b = cur(), v = viewOf(b), { row, line } = here(b), all = sectionsOf(v), index = new Map(all.map((s, k) => [s, k]));
  let t = sectionTokens.get(b);
  if (t?.version !== b.ver) sectionTokens.set(b, t = { version: b.ver, token: new SectionsToken() });
  const records = all.map(s => [s.start, s.end, (s.parent && index.get(s.parent)) ?? false, s.body, s.body && folded(v, s.id), lineStartB(b, s.start + 1) + 1]);
  return [t.token as unknown as SchemeValue, line - 1, (row && index.get(row.sec)) ?? false, records] as SchemeValue;
});
L.D('%git-section-toggle!', 'TOKEN INDEX', 'Fold or unfold the section INDEX of the drawing %git-sections named TOKEN in the current buffer, and draw the view again with point on its heading.', (args: SchemeValue[]) => {
  if (args.length !== 2) return signal('wrong-number-of-arguments', '%git-section-toggle!', args.length);
  const [token, index] = args, b = cur(), v = viewOf(b);
  here(b);
  const t = sectionTokens.get(b);
  if (!t || t.version !== b.ver || t.token !== token) return signal('user-error', 'Stale Git sections; read them again');
  const s = Number.isInteger(index) ? sectionsOf(v)[index as number] : undefined;
  if (!s) return signal('user-error', 'No Git section at that index', index);
  if (!s.body) return signal('user-error', 'Nothing to fold here');
  v.folds.set(s.id, !folded(v, s.id));
  draw(b, s.id);
  return true;
});
function rowSelection(b: EdBuffer, v: GitView, row: GitRow, path: string): SideDiffSelection {
  const win = E.sel!, frame = Ed.frameContext(), tab = frame.tab, binding = win.displayBinding, ver = b.ver, repo = v.repo;
  const origin = () => {
    if (Ed.frameContext() !== frame || frame.sel !== win || frame.tab !== tab || win.displayBinding !== binding || win.buffer !== b ||
        b.shared || b.excerpt || b.excerptList || b.restriction || b.ver !== ver || here(b).row !== row ||
        (row.at?.file?.path ?? row.visit?.path) !== path || v.repo !== repo)
      signal('user-error', 'Version control file selection changed');
    Ed.checkWorktreeRepo(repo);
  };
  const changed = (): never => signal('user-error', 'The displayed file changed; refresh the version control view');
  origin();
  const current = statusPlace(repo, path), was = v.kind === 'status' ? v.model.places.get(path) : current;
  if (was?.key !== current?.key) return changed();
  if (!was?.listed?.referent || !was.rootRevision) return signal('user-error', `${pathLabel(path)} is not in the work tree or cannot be verified`);
  if (Vc.worktreeScopeOf?.(repo)?.cwd.revision?.() !== was.rootRevision) return changed();
  const spelling = join(repo.root, path.replace(/\/$/, '')), prefix = repo.root.replace(/\/$/, '') + '/', files = Ed.host.files!;
  const resolved = files.truename(spelling);
  if (!resolved.startsWith(prefix)) return signal('user-error', 'The selected file resolves outside the work tree');
  const rel = resolved.slice(prefix.length), target = resolved === spelling ? was : statusPlace(repo, rel);
  // Follow an in-tree leaf link only via its independently checked, root-relative regular target.
  if (target?.rootRevision !== was.rootRevision || target.listed?.entryRevision !== was.listed.referent) return changed();
  const check = () => {
    origin();
    if (statusPlace(repo, path)?.key !== was.key || files.truename(spelling) !== resolved ||
        resolved !== spelling && statusPlace(repo, rel)?.key !== target.key) changed();
  };
  return { spelling, resolved, listed: target.listed, root: { path: repo.root, revision: was.rootRevision }, check };
}
CMD('git-status-visit', '', '', 'Show or visit what is at point (RET): a commit, in the revision buffer; the log\'s next page on its last line; else the file, on a hunk at its line, an untracked directory\'s listing. A file not in the work tree (deleted) is not visited.', () => {
  const b = cur(), v = viewOf(b), r = here(b).row;
  if (r && r.show) return v.kind === 'ext' ? v.ext.show(v.repo, r.show) : revision(v.repo, r.show);
  if (r && r.more) return v.kind === 'status' ? Ed.callWithEditorIO(intern('git-status-more'), []) : v.kind === 'ext' ? v.ext.more!(b) : L.call('git-log-more', []);
  if (v.kind === 'blame' && r?.visit) {
    Ed.checkWorktreeRepo(v.repo);
    const src = blameInputs.get(b)!.src;
    if (!src || !E.buffers.includes(src)) return signal('user-error', 'The blamed source buffer was killed; visit the file and blame it again');
    const w = Ed.windowFor(src);
    if (w) Ed.selectWindow(w); else Ed.setWindowBuffer(src);
    src.pt = lineStartB(src, r.visit.line); Ed.scheduleRender(); return false;
  }
  if (!r?.visit) return signal('user-error', 'Nothing to visit here');
  const { path, line } = r.visit, selection = rowSelection(b, v, r, path);
  const visit = () => {
    selection.check();
    if (path.endsWith('/')) return Ed.callWithEditorIO(intern('dired'), [Ed.worktreeDirectory(selection.resolved, selection.listed, selection.check)]);
    return Ed.worktreeFile(selection).then(file => { selection.check(); return L.call('visit-buffer-location', [file, line]); });
  };
  return v.kind === 'ext' && v.ext.checkVisit ? v.ext.checkVisit().then(visit) : visit();
});

function comparisonPath(path: string | null): string {
  if (!path || path.includes('\0') || displayOnlyPath(path) || path.split('/').some(p => !p || p === '.' || p === '..' || /^\.git$/i.test(p)))
    return signal('user-error', 'Invalid repository file path for comparison') as never;
  return path;
}

/* The patch metadata belongs to the file heading. Hunk headings and lines
   get it from their own parent section, never a pathname lookup in the model. */
function revisionFileAt(v: GitView, row: GitRow) {
  const heading = row.sec.parent;
  return row.revisionFile ?? (heading && v.rows[heading.start]?.revisionFile) ?? undefined;
}

L.D('%git-compare-row', '', 'Issue the available comparison sources for the exact Git file row at point.', (args: SchemeValue[]) => {
  if (args.length) return signal('wrong-number-of-arguments', '%git-compare-row');
  const b = cur(), v = viewOf(b), row = here(b).row;
  if (!row) return signal('user-error', 'No file on this line');
  if (v.kind === 'status') {
    const at = row.at, file = at?.file;
    if (!at || !file) return signal('user-error', 'No file on this line');
    if (file.gitlink || file.path.endsWith('/')) return signal('user-error', `${shown(file.path)} is not a regular file`);
    const path = comparisonPath(file.path), selection = rowSelection(b, v, row, path);
    // Both names come from this same porcelain record. An unstaged edit of
    // a staged rename has its index blob at the new name and HEAD at the old.
    const rec = file.record, headPath = rec[0] === '2' ? comparisonPath(gitPath(rec.slice(rec.indexOf('\0') + 1))) : path;
    const oid = v.model.oid, head: SideDiffRevisionSource = oid === null ? { kind: 'missing', label: 'unborn HEAD' }
      : { kind: 'revision', rev: oid, label: 'HEAD' };
    const unmerged = at.part === 'unmerged';
    const alternatives: SchemeValue[] = [intern(unmerged ? 'git-unmerged' : 'git-status'),
      L.list(intern('head'), EdSideDiffVc.issue(v.repo, path, head, selection, headPath)),
      L.list(intern('conflict'), EdSideDiffVc.issue(v.repo, path, { kind: 'conflict' }, selection))];
    if (!unmerged) {
      const indexPath = comparisonPath(file.orig && at.part === 'unstaged' ? file.orig : path);
      const field = rec[0] === '?' ? [] : fields(rec, rec[0] === '2' ? 9 : 8)[0];
      const entry = field[4] && field[4] !== '000000' ? `${field[4]} ${field[7]} 0\t${indexPath}` : '';
      alternatives.push(L.list(intern('index'), EdSideDiffVc.issue(v.repo, path, { kind: 'index', entry }, selection, indexPath)));
    }
    return L.list(...alternatives);
  }
  if (v.kind !== 'show') return signal('user-error', 'Not a Git status or revision buffer');
  const file = revisionFileAt(v, row);
  if (!file) return signal('user-error', 'No file on this line');
  if (file.notUtf8) return signal('user-error', 'Invalid repository file path for comparison');
  const path = comparisonPath(file.newPath ?? file.oldPath), rev = v.show.oid;
  if (file.oldMode === '160000' || file.newMode === '160000') return signal('user-error', `${shown(path)} is not a regular file`);
  return L.list(intern('git-revision'), L.list(intern('revision'), EdSideDiffVc.issue(v.repo, path,
    { kind: 'revision', rev, label: rev.slice(0, 12) }, rowSelection(b, v, row, path))));
});

/* ---------- the log and the revision buffer ---------- */
/* The repository a log or a commit is shown for: a git buffer's, else git's around the current buffer's
   directory, a jj workspace refused (DOING says what it would do). */
function gitRepo(doing: string): VcRepo {
  const why = Ed.proc.refusal();
  if (why) signal('process-error', why);
  const b = cur();
  if (b.gitView && viewOf(b).repo.vcs === 'git') return viewOf(b).repo;
  const dir = directoryOf(b), r = dir ? Vc.repo(dir) : null;
  if (!r) signal('user-error', `Not in a repository: ${dir || 'no directory'}`);
  if (r!.vcs === 'jj') signal('user-error', `${r!.root} is a jj workspace: ${doing}`);
  return r!;
}

/* Show HEAD's log in the repository's log buffer, read again from HEAD when it is open. The command ends at once;
   the first page comes in the background. */
function openLog(r: VcRepo): EdBuffer {
  const b = viewBuffer(r, 'log', 'git-log-mode', () => ({ ...newView(r), kind: 'log', log: { commits: [], more: false, reading: null, note: null } }));
  const v = viewOf(b); Ed.checkWorktreeRepo(v.repo); v.repo = r;
  b.pt = 0;
  Ed.setWindowBuffer(b); Ed.scheduleRender();
  return b;
}
/* Show the commit REV names (a hash or a stash's name from a git buffer's line) in R's revision buffer. */
async function revision(r: VcRepo, rev: string): Promise<false> {
  const why = Ed.proc.refusal();
  if (why) signal('process-error', why);
  const frame = Ed.frameContext(), win = E.sel!, origin = cur(), version = origin.ver, point = origin.pt, row = here(origin).row;
  const binding = win.displayBinding, tab = frame.tab;
  const check = () => {
    if (frame.sel !== win || frame.tab !== tab || win.buffer !== origin || win.displayBinding !== binding ||
        origin.ver !== version || origin.pt !== point || here(origin).row !== row)
      signal('user-error', 'Stale commit row; visit it again');
  };
  const oid = await resolve(r, rev);
  Ed.withCommandFrame(frame, check);
  if (!oid) signal('user-error', `Not a commit: ${shown(rev)}`);
  const s = await readShow(r, oid!);
  return Ed.withCommandFrame(frame, () => {
    check();
    const b = viewBuffer(r, 'show', 'git-revision-mode', () => ({ ...newView(r), kind: 'show', show: s })), v = viewOf(b) as GitShowView;
    ++v.seq;   // a refresh still reading draws nothing
    if (v.show.oid !== s.oid) { v.folds.clear(); b.pt = 0; }
    v.repo = r; v.show = s; draw(b);
    Ed.retainWorktreeRepo(b, r);
    Ed.setWindowBuffer(b); Ed.scheduleRender();
    return false as const;
  });
}

/* ---------- views for other version control ---------- */
/* Show MODEL of KIND for R in KIND's buffer for R, `*NAME: REPO*` (with <2> when that name is taken), made when
   none is open. FRESH: it shows another thing than before (another change), so its folds are forgotten and point
   goes to its start. A read of it still running draws nothing. */
function openView(r: VcRepo, kind: VcViewKind, model: unknown, fresh: boolean): EdBuffer {
  let b = E.buffers.find(x => { const v = ownedViews.get(x)?.view; return !!v && v.kind === 'ext' && v.ext === kind && v.repo.root === r.root; });
  if (!b) {
    const name = `*${kind.name}: ${repoName(r)}*`;
    b = freshViewBuffer(name);
    b.mode = kind.mode; b.readOnly = true; b.evilState = 'motion';
    ownView(b, { ...newView(r), kind: 'ext', ext: kind, model });
    b.pt = 0;
  }
  const v = viewOf(b) as GitExtView;
  Ed.retainWorktreeRepo(b, r);
  v.repo = r;
  ++v.seq;
  if (fresh) { v.folds.clear(); b.pt = 0; }
  v.model = model; draw(b);
  Ed.setWindowBuffer(b); Ed.scheduleRender();
  if (viewOf(b) !== v || v.model !== model || v.repo !== r) signal('user-error', 'Stale version control publication');
  return b;
}
/* The model of B, a buffer of KIND. */
function modelOf(b: EdBuffer, kind: VcViewKind): unknown {
  const v = b.gitView ? viewOf(b) : undefined;
  return v && v.kind === 'ext' && v.ext === kind ? v.model : signal('user-error', `Not a ${kind.name} buffer`);
}
/* What the line at point in B, a buffer of KIND, says RET does there. */
function atPoint(b: EdBuffer, kind: VcViewKind): VcRowExtra | null {
  modelOf(b, kind);
  const r = here(b).row;
  return r && (r.visit || r.show || r.more) ? { visit: r.visit, show: r.show, more: r.more } : null;
}
/* What the lines of B, a buffer of KIND, say RET does there: in Visual state the selected lines' (Visual state then
   left), else the line at point's; lines that say nothing are left out. */
function selectedRows(b: EdBuffer, kind: VcViewKind): VcRowExtra[] {
  modelOf(b, kind);
  const v = viewOf(b);
  let rows: (GitRow | undefined)[];
  if (EvilCore.stateOf(b) === 'visual') {
    const [s, e] = EvilCore.visualRange(b, true);
    EvilCore.setState(b, 'motion');
    rows = v.rows.slice(lineNoB(b, s) - 1, lineNoB(b, Math.max(s, e - 1)));
  } else rows = [here(b).row];
  return rows.filter((r): r is GitRow => !!r && !!(r.visit || r.show || r.more)).map(r => ({ visit: r.visit, show: r.show, more: r.more }));
}
/* Replace a verified external model without exposing its mutable row table. */
const redraw = (b: EdBuffer, model?: unknown) => {
  if (model !== undefined) {
    const v = viewOf(b);
    if (v.kind !== 'ext') return signal('user-error', 'Not an external version control view');
    v.model = model;
  }
  draw(b); Ed.scheduleRender();
};
globalThis.VcView = { faces: F, open: openView, model: modelOf, at: atPoint, selected: selectedRows, redraw, refresh, hunks, fileHeading, shown,
  fileSelection(b, kind) {
    const v = viewOf(b), row = here(b).row, path = row?.visit?.path;
    if (v.kind !== 'ext' || v.ext !== kind || !row || !path) return signal('user-error', 'No file with a readable name at point');
    return { repo: v.repo, path, file: revisionFileAt(v, row), selection: rowSelection(b, v, row, path) };
  },
};

/* ---------- blame ---------- */
/* P's true name, every symbolic link followed; P where the host cannot say. */
const truename = (p: string) => { try { return Ed.host.files!.truename(p); } catch (e) { return p; } };
/* The day of an author date (seconds since the epoch and git's zone, `+0100`) in the author's own zone, as
   `YYYY-MM-DD`; ? for a time that is no date. */
function dayOf(time: string, tz: string): string {
  const z = /^([+-])(\d\d)(\d\d)$/.exec(tz), off = z ? (z[1] === '-' ? -1 : 1) * (Number(z[2]) * 60 + Number(z[3])) * 60 : 0;
  const d = new Date((Number(time) + off) * 1000);
  return /^\d+$/.test(time) && !isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : '?'.padEnd(10);
}
/* `git blame --porcelain`'s output as a line for each of the file's, in order: each line's group starts with `OID
   ORIG FINAL [COUNT]`, a commit's headers (author, author-time, author-tz and others) follow only the first time
   it is named, and the line's text follows a TAB. A line not committed has the zero hash. Anything else is
   refused. */
function* readBlame(out: string, first: number, onAuthor?: (width: number) => void): Generator<GitBlameLine, undefined> {
  type Header = { oid: string; author: string; time: string; tz: string; commit?: GitBlameCommit };
  const commits = new Map<string, Header>();
  const bad = (l: string): never => signal('process-error', `git blame printed a line Edwin cannot read: ${shown(l.slice(0, 200))}`);
  let at: Header | undefined;
  for (let i = 0; i < out.length;) {
    const nl = out.indexOf('\n', i), end = nl === -1 ? out.length : nl, l = out.slice(i, end);
    i = end + 1;
    if (l.startsWith('\t')) {
      if (!at) return bad(l);
      if (!at.commit) {
        const uncommitted = /^0+$/.test(at.oid), author = uncommitted ? 'Not committed yet' : at.author;
        at.commit = Object.freeze({ oid: at.oid, author, date: uncommitted ? '          ' : dayOf(at.time, at.tz), uncommitted });
        onAuthor?.(author.length);
      }
      yield { commit: at.commit, text: l.slice(1) };
      at = undefined;
      continue;
    }
    const h = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) \d+ (\d+)(?: \d+)?$/.exec(l);
    if (h && !at) {
      if (Number(h[2]) !== first++) return bad(l);
      at = commits.get(h[1]);
      if (!at) { at = { oid: h[1], author: '', time: '', tz: '' }; commits.set(at.oid, at); }
      continue;
    }
    if (!at) { if (l) bad(l); continue; }
    const sp = l.indexOf(' '), key = sp < 0 ? l : l.slice(0, sp);
    if (key === 'author') at.author = l.slice(sp + 1);
    else if (key === 'author-time') at.time = l.slice(sp + 1);
    else if (key === 'author-tz') at.tz = l.slice(sp + 1);
  }
  if (at) bad(`${at.oid} with no line after it`);
}

/* The blame buffer's lines: line K is the file's line K, its commit's short hash, author and day, then its text
   (a control character but TAB shown as ?). A last line past the file's says when it is being read or could not
   be, or that the file is empty. */
function blameEntry(line: HistoryLine, l: GitBlameLine, k: number, path: string, s: EdHistoryLayout, heads: Map<GitBlameCommit, string>) {
  const c = l.commit;
  let head = heads.get(c);
  if (head === undefined) {
    const a = shown(c.author), author = a.length > s.width ? a.slice(0, Math.max(0, s.width - 1)) + MARK : a.padEnd(s.width);
    head = c.oid.slice(0, 8) + s.gap + author + s.gap + c.date; heads.set(c, head);
  }
  const text = l.text.replace(/\r$/, '').replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, '?');
  line('l' + k, head + s.gap + text, [[0, 8, c.uncommitted ? s.dim : s.hash], [8 + s.gap.length, head.length, s.dim]],
    { show: c.uncommitted ? undefined : c.oid, visit: { path, line: k + 1 } });
}
function blameTail(line: HistoryLine, g: GitBlame) {
  const tail = (text: string) => line('tail', text, [[0, text.length, F.DIM]]);
  if (g.reading) tail(`(blaming ${shown(g.path)}…)`);
  else if (g.note) tail(`(${g.note})`);
  else if (g.lines && !g.lines.length) tail('(the file is empty)');
}
function drawBlame(v: GitBlameView, d: Drawer) {
  const g = v.blame, heads = new Map<GitBlameCommit, string>();
  g.lines?.forEach((l, k) => blameEntry(d.line, l, k, g.path, g.layout!, heads));
  blameTail(d.line, g);
}

/* Blame the file the current buffer visits in `*git-blame: PATH*`, beside it: the blame in the window the file
   was in and the file in a new window on its right (or the blame selected where it is already shown), point on
   the line point was on in the file once the blame is read. The command ends at once; the blame is read in the
   background. The file is taken by its true name, so a name through a symbolic link blames, and selects, the
   file it names. */
function openBlame(r: VcRepo, src: EdBuffer, line: number): EdBuffer {
  const file = Ed.host.files!.truename(src.file!), input = Ed.gitBlameInput(r, file, src), path = input.path;
  let b = E.buffers.find(x => blameBuffers.get(x)?.file === file);
  if (!b) {
    const name = `*git-blame: ${shown(path)}*`;
    b = freshViewBuffer(name);
    b.mode = 'git-blame-mode'; b.readOnly = true; b.evilState = 'motion';
    ownView(b, { ...newView(r), kind: 'blame', blame: { file, path, lines: null, reading: false, note: null, line } });
    b.pt = 0;
  } else {
    const v = viewOf(b) as GitBlameView;
    Ed.checkWorktreeRepo(v.repo); v.repo = r; v.blame.line = line;
  }
  blameBuffers.set(b, { file, src, prepared: input });
  const shownIn = Ed.windowFor(b);
  if (shownIn) Ed.selectWindow(shownIn);
  else { Ed.splitWindow(E.sel, 'right'); Ed.setWindowBuffer(b); }
  Ed.scheduleRender();
  return b;
}

interface HistoryRead {
  buffer: EdBuffer; view: GitLogView | GitBlameView; repo: VcRepo; frame: EdFrameState; seq: number; version: number;
  next: boolean; claimed: boolean; detached: boolean; cancel?: () => void; input?: () => EdBlameInput;
  request?: SchemeValue;
  drawing?: HistoryDrawing;
}
const historyReads = new WeakMap<EdBuffer, HistoryRead>();
const blameBuffers = new WeakMap<EdBuffer, { file: string; src: EdBuffer; prepared?: EdBlameInput }>();
const blameInputs = new WeakMap<EdBuffer, EdBlameInput>();
const historyError = (why: string): never => signal('user-error', why);
const beforeHistoryKill = H.bufferKilled;
H.bufferKilled = b => { historyReads.get(b)?.cancel?.(); historyReads.delete(b); beforeHistoryKill?.(b); };
function checkHistoryRow(b: EdBuffer, v: GitLogView | GitBlameView, line: number, row: GitRow | undefined) {
  if (v.kind === 'log') {
    const at = line - 2, oid = at >= 0 && at < v.log.commits.length ? v.log.commits[at].oid : undefined;
    const more = !v.log.reading && v.log.more && line === v.rows.length;
    if (row?.show !== oid || row?.commit !== oid || !!row?.more !== more || row?.visit || row?.stash)
      historyError('Not the issued commit row');
  } else {
    const l = v.blame.lines?.[line - 1], oid = l && !l.commit.uncommitted ? l.commit.oid : undefined;
    if (row?.show !== oid || row?.visit?.path !== (l ? v.blame.path : undefined) ||
        row?.visit?.line !== (l ? line : undefined) || row?.commit || row?.more || row?.stash)
      historyError('Not the issued blame row');
    if (l && !oid) blameInputs.get(b)!.check();
  }
}

function currentRead(req: HistoryRead) {
  const { buffer, view, version, seq } = req;
  if (historyReads.get(buffer) !== req || buffer.ver !== version || view.seq !== seq || view.repo !== req.repo || viewOf(buffer) !== view)
    historyError('Stale Git history request');
}
function historyRequest(ctx: EdWorktreeContext, kind: 'log' | 'blame', filter: SchemeValue) {
  if (filter === false) return undefined; // general read-only cursor, never a display capability
  const q = historyReads.get(ctx.origin);
  if (!q || !ctx.request || ctx.request !== q.request || q.view.kind !== kind || q.frame !== ctx.frame ||
      q.claimed || !Array.isArray(filter) || filter.length !== 2 ||
      filter[0] !== intern(q.next ? 'next' : 'refresh') || filter[1] !== q.seq ||
      q.view.repo.root !== ctx.repo.root) return historyError('Not an issued Git history request');
  currentRead(q); q.claimed = true; q.cancel = ctx.cancel;
  return q;
}
// Build privately in small slices; publication swaps a finished snapshot or replaces just
// the footer. Loading and appending a page never walks the commits already on screen.
class HistoryDrawing {
  readonly rope = new globalThis.Rope();
  readonly rows: GitRow[] = [];
  readonly text: string[] = [];
  readonly keep: number;
  readonly top: GitSection;
  constructor(view: GitView, keep: number) {
    this.keep = keep;
    this.top = keep ? view.top : { id: '', start: 0, end: 0, body: true, parent: null, children: [] };
  }
  line: HistoryLine = (key, text, spans = [], extra) => {
    this.text.push(text, '\n');
    this.rows.push({ id: '\0' + key, sec: this.top, spans, ...extra });
  };
  flush() {
    if (!this.text.length) return;
    this.rope.splice(this.rope.length, 0, this.text.join(''));
    this.text.length = 0;
  }
  install(b: EdBuffer, v: GitView) {
    this.flush();
    const was = here(b, false), keep = this.keep;
    const saved = E.inhibitModHooks; E.inhibitModHooks = true;
    try {
      if (keep) {
        const start = lineStartB(b, keep + 1);
        Ed.editText(b, start, b.rope.length - start, this.rope.toString());
        v.rows.length = keep;
        for (const row of this.rows) v.rows.push(row);
        Ed.clearUndo(b);
      } else {
        Ed.resetLocalText(b, this.rope);
        v.rows = this.rows; v.top = this.top;
      }
      this.top.end = v.rows.length; ownedViews.get(b)!.version = b.ver; b.modified = false;
    } finally { E.inhibitModHooks = saved; }
    if (was.line <= keep) return;
    let k = was.line - 1;
    if (was.row && v.rows[k]?.id !== was.row.id) {
      const at = was.row.commit ? this.rows.findIndex(row => row.id === was.row!.id)
        : this.rows.at(-1)?.id === was.row.id ? this.rows.length - 1 : -1;
      if (at >= 0) k = keep + at;
    }
    const pos = lineStartB(b, Math.min(k + 1, v.rows.length));
    b.pt = Math.min(pos + (was.row && v.rows[k]?.id === was.row.id ? was.col : 0), Ed.eol(b.rope, pos));
  }
}
async function prepareHistory(q: HistoryRead, ctx: EdWorktreeContext, d: HistoryDrawing, count: number,
                              emit: (i: number) => void) {
  let deadline = performance.now() + 4;
  for (let i = 0; i < count; i++) {
    emit(i);
    if ((i & 63) !== 63) continue;
    d.flush();
    if (performance.now() >= deadline) {
      const turn = Promise.withResolvers<void>(); setTimeout(turn.resolve, 0); await turn.promise;
      ctx.check(); currentRead(q);
      deadline = performance.now() + 4;
    }
  }
  q.drawing = d;
}
function drawHistoryFooter(b: EdBuffer, v: GitLogView | GitBlameView) {
  const n = v.kind === 'log' ? v.log.commits.length : v.blame.lines?.length;
  if (!n) { draw(b); return; }
  const d = new HistoryDrawing(v, n + (v.kind === 'log' ? 1 : 0));
  if (v.kind === 'log') logTail(d.line, v.log); else blameTail(d.line, v.blame);
  d.install(b, v);
}
function finishHistory(q: HistoryRead, repo: VcRepo) {
  const { buffer, view } = q;
  if (!q.detached) view.repo = repo;
  historyReads.delete(buffer);
  q.drawing!.install(buffer, view);
  if (view.kind === 'blame' && view.blame.line !== null && view.blame.lines) {
    buffer.pt = lineStartB(buffer, Math.max(1, Math.min(view.blame.line, view.blame.lines.length)));
    for (const w of Ed.windowList()) if (w.buffer === buffer && w !== E.sel) w.pt = buffer.pt;
    view.blame.line = null;
  }
  Ed.scheduleRender();
  return buffer;
}
(Ed.worktreeProviders ??= {})['git:log'] = (ctx, filter) => {
  const q = historyRequest(ctx, 'log', filter), g = q && (q.view as GitLogView).log;
  const skip = q?.next ? g!.commits.length : 0;
  let refs = q?.next ? g!.refs : undefined;
  return Ed.gitHistoryPage<GitLogEntry>(ctx, {
    batch: q ? PAGE : 0, count: q && !q.next ? Math.max(PAGE, g!.commits.length) : q ? PAGE : Number.MAX_SAFE_INTEGER,
    async fetch(at, n) {
      if (q) currentRead(q);
      refs ??= await logRefs(ctx.repo);
      const items = await readCommits(ctx.repo, refs, skip + at, n + 1);
      const more = items.length > n;
      if (more) items.pop();
      return { items, more };
    },
    row: c => [c.oid, refs!.tip!, [c.hash, c.refs, c.author, c.date, c.subject]],
    prepare: q && (async (items, more, style) => {
      const old = g!.layout;
      const append = !!(skip && old && old.hash === style.hash && old.ref === style.ref && old.dim === style.dim &&
        old.gap === style.gap && old.tail === style.tail && old.open === style.open && old.close === style.close);
      const d = new HistoryDrawing(q.view, append ? skip + 1 : 0);
      if (!append) logHeading(d.line, ctx.repo, refs!.tip === null);
      const prefix = append ? 0 : skip;
      await prepareHistory(q, ctx, d, prefix + items.length,
        i => logEntry(d.line, i < prefix ? g!.commits[i] : items[i - prefix], style));
      logTail(d.line, { reading: null, note: null, more }); d.flush();
    }),
    install: q && ((items, more, layout) => {
      currentRead(q);
      // Revision traversal and its labels are independent of later ref changes.
      resetDisplayCheck(q.buffer);
      if (q.next) for (const c of items) g!.commits.push(c); else g!.commits = items;
      g!.refs = refs; g!.more = more; g!.reading = null; g!.layout = layout;
      return finishHistory(q, ctx.repo);
    }),
  });
};
Ed.worktreeProviders['git:blame'] = (ctx, filter) => {
  const q = historyRequest(ctx, 'blame', filter);
  const origin = ctx.origin, file = origin.file;
  if (!q && (origin.shared || !file?.startsWith('/') || H.remoteFiles?.isPath(file)))
    return historyError('Blame needs a local visited file');
  const input = q ? q.input!() : Ed.gitBlameInput(ctx.repo, Ed.host.files!.truename(file!), origin);
  const source = q && blameBuffers.get(q.buffer);
  let contents: string | undefined;
  let head: string | null | undefined;
  let index: string | undefined;
  async function checkInputs(repo: VcRepo, check: () => void) {
    // Blame uses the index as well as HEAD. Only inspect the stages of this
    // exact file; hashing an unrelated large index for every line page is not necessary.
    const [now, x] = await Promise.all([resolve(repo, 'HEAD'),
      Vc.run(repo, ['ls-files', '--stage', '-z', '--', input.path], { ...READ, maxBytes: 64 * 1024, literalPaths: true })]);
    if (x.code !== 0 || badRead(x)) failed(x, 'git ls-files');
    let stages = '';
    for (const l of x.out.split('\0')) {
      if (!l) continue;
      const tab = l.indexOf('\t'), stage = l.slice(0, tab);
      if (l.slice(tab + 1) !== input.path || !/^[0-7]{6} [0-9a-f]{40,64} [0-3]$/.test(stage))
        historyError('Invalid index record for the blamed file');
      stages += stage + ';';
    }
    if (head !== undefined && (head !== now || index !== stages)) historyError('HEAD or the index changed during blame; refresh it');
    head = now; index = stages; check(); input.check();
  }
  let cursor: Generator<GitBlameLine, undefined> | undefined, ahead: GitBlameLine | undefined, width = 0;
  return Ed.gitHistoryPage<GitBlameLine>(ctx, {
    batch: 0, count: Number.MAX_SAFE_INTEGER,
    async fetch(at, n) {
      if (q) currentRead(q);
      if (!cursor) {
        if (contents === undefined) contents = await input.read(ctx.onClose);
        ctx.check(); input.check(); await checkInputs(ctx.repo, ctx.check);
        // The display requests the complete already-opened file under READ's 16 MiB
        // output cap. A standalone cursor reads only the prefix its caller requested.
        const range = q || contents === '' ? [] : ['-L', `${at + 1},+${n + 1}`];
        const x = await Vc.run(ctx.repo, ['blame', '--porcelain', ...range, '--contents', '-', '--', input.path],
          { ...READ, lossy: true, input: contents });
        if (badRead(x)) failed(x, 'git blame');
        if (x.code !== 0) signal('process-error', `Not blamed: ${reason(x)} (see *vc-process*)`);
        if (q) contents = undefined; // Sent once. No path is reopened to obtain subsequent rows.
        input.check(); cursor = readBlame(x.out, at + 1, q && (n => { if (n > width) width = n; }));
      }
      const items: GitBlameLine[] = [];
      if (ahead) items.push(ahead);
      while (items.length < n) {
        const record = cursor.next();
        if (record.done) break;
        items.push(record.value);
      }
      ahead = cursor.next().value; const more = !!ahead;
      if (!q) {
        if (more && !cursor.next().done) historyError('Git blame exceeded its requested line range');
        cursor = undefined; ahead = undefined;
        if (!more) await checkInputs(ctx.repo, ctx.check);
      } else if (!more) cursor = undefined;
      return { items, more };
    },
    row: ({ commit: c, text }, i) => [i + 1, [c.oid, head, index, input.stamp, input.version], [c.author, c.date, text]],
    prepare: q && (async (items, _more, style) => {
      style.width = Math.min(width, style.width);
      const g = (q.view as GitBlameView).blame, d = new HistoryDrawing(q.view, 0), heads = new Map<GitBlameCommit, string>();
      if (!items.length) blameTail(d.line, { ...g, lines: items, reading: false });
      await prepareHistory(q, ctx, d, items.length, i => blameEntry(d.line, items[i], i, input.path, style, heads));
      d.flush();
    }),
    install: q && ((items, _more, layout) => {
      currentRead(q); input.check();
      const g = (q.view as GitBlameView).blame;
      // The pull is about to retire; its ctx.check() and, for detached reads, its child
      // repo die with it. Verify the published binding on the retained display pin instead.
      const { buffer, view, frame } = q, repo = q.detached ? q.repo : ctx.repo;
      const win = q.detached ? undefined : ctx.win, binding = win?.displayBinding, tab = frame.tab;
      const issued = () => {
        if (viewOf(buffer) !== view || view.repo !== repo || blameBuffers.get(buffer) !== source ||
            blameInputs.get(buffer) !== input || win && (frame.tab !== tab || win.buffer !== buffer || win.displayBinding !== binding))
          historyError('The blamed source or display changed; refresh its blame');
      };
      verifyDisplay(buffer, repo, fork => { issued(); return checkInputs(fork, issued); }, frame);
      g.lines = items; g.reading = false; g.layout = layout;
      blameInputs.set(q.buffer, input);
      return finishHistory(q, ctx.repo);
    }),
  });
};

function startHistory(b: EdBuffer, kind: 'log' | 'blame', next: boolean, detached: boolean) {
  const why = Ed.proc.refusal();
  if (why) signal('process-error', why);
  const v = viewOf(b);
  if (v.kind !== kind || next && v.kind !== 'log') return historyError('Not the requested Git history display');
  const repo = v.repo;
  let input: HistoryRead['input'];
  if (v.kind === 'log') {
    if (next && (v.log.reading || !v.log.more)) return historyError('No available next log page');
    v.log.reading = next ? 'next' : 'all'; v.log.note = null;
  } else {
    const binding = blameBuffers.get(b)!;
    const src = E.buffers.includes(binding.src) ? binding.src : null, ver = src?.ver, prepared = binding.prepared;
    delete binding.prepared;
    input = () => {
      if (src && (src.ver !== ver || !E.buffers.includes(src))) return historyError('The blamed source changed before its read');
      return prepared ?? Ed.gitBlameInput(repo, binding.file, src);
    };
    v.blame.reading = true; v.blame.note = null;
  }
  historyReads.get(b)?.cancel?.();
  drawHistoryFooter(b, v); Ed.scheduleRender();
  const seq = ++v.seq, frame = Ed.frameContext();
  const q: HistoryRead = { buffer: b, view: v, repo, frame, seq, version: b.ver, next, input, detached, claimed: false };
  historyReads.set(b, q);
  const filter = [intern(next ? 'next' : 'refresh'), seq];
  const run = async () => {
    if (!detached) {
      const k = intern(kind), origin = L.call('%worktree-origin', [intern('git'), k, filter]);
      q.request = origin;
      await Ed.callWithEditorIO(intern('worktree--history-pull'), [origin, k, filter], 'background');
    } else {
      // Check the retained display pin, but allocate a fresh child scope:
      // superseding this read must not cancel siblings using the display pin.
      Ed.checkWorktreeRepo(repo);
      const stops = new Set<() => void>();
      let closed = false, source: EdWorktreeSource | undefined;
      const cancel = () => { closed = true; for (const stop of stops) stop(); stops.clear(); };
      const onClose = (f: () => void) => { if (closed) f(); else stops.add(f); };
      q.cancel = cancel;
      try {
        const fork = Ed.forkWorktreeRepo(repo, onClose);
        // A detached read has no Scheme origin; use this private invocation's own token.
        q.request = filter;
        const ctx: EdWorktreeContext = { origin: b, repo: fork, request: filter, frame, win: frame.sel!, cancel, onClose,
          check() { currentRead(q); Ed.checkWorktreeRepo(fork); } };
        ctx.check(); source = Ed.worktreeProviders[`git:${kind}`]!(ctx, filter);
        let count = 0;
        for (;;) {
          const p = await source.read(64, 4);
          count += p.rows.length;
          if (p.done) { source.publish!(count); break; }
          const turn = Promise.withResolvers<void>(); setTimeout(turn.resolve, 0); await turn.promise;
        }
      } finally { source?.close(); cancel(); }
    }
  };
  void run().catch(error => {
    if (historyReads.get(b) !== q || !E.buffers.includes(b) || b.ver !== q.version) return;
    historyReads.delete(b);
    if (v.kind === 'log') { v.log.reading = null; v.log.note = 'the log could not be read: see *vc-process*'; }
    else { v.blame.reading = false; v.blame.note = 'the blame could not be read: see *vc-process*'; }
    drawHistoryFooter(b, v); Ed.scheduleRender(); Ed.reportError(error);
  });
  return false;
}
function refreshHistory(b: EdBuffer) {
  const v = viewOf(b);
  if (v.kind === 'log' || v.kind === 'blame') startHistory(b, v.kind, false, true);
}
const historyOrigins = new WeakMap<object, { src: EdBuffer; ver: number; line: number }>();
L.D<SchemeProcedure>('%git-history-request', 'KIND', 'Pin the source and backend choice without running Git or walking directories.', ([kind]) => {
  const src = cur(), vcs = Ed.vcViewRepo?.(src), blame = kind === intern('blame');
  if (!blame && kind !== intern('log')) return historyError('Unknown Git history kind');
  if (blame && (vcs || !src.file?.startsWith('/')))
    return historyError(`${shown(src.name)} visits no file: git-blame blames a file's lines`);
  if (blame && H.remoteFiles?.isPath(src.file!)) return historyError('Git blame is not available for SSH files');
  if (blame && src.shared) return historyError('Blame needs a local visited file');
  const backend = intern(blame ? 'git' : vcs?.vcs ?? 'auto');
  const origin = L.call('%worktree-origin', [backend, kind, false]);
  historyOrigins.set(origin as object, { src, ver: src.ver, line: blame ? lineNoB(src, src.pt) : 1 });
  return [origin, backend];
});
L.D<SchemeProcedure>('%git-history-display!', 'ORIGIN REPO KIND', 'Show a loading display for the checked repository at its original source.', ([origin, repo, kind]) => {
  const captured = historyOrigins.get(origin as object);
  if (!captured || captured.src !== cur() || captured.src.ver !== captured.ver || kind !== intern('log') && kind !== intern('blame'))
    return historyError('Stale Git history display request');
  historyOrigins.delete(origin as object);
  Ed.takeWorktreeDisplay(origin, repo, kind === intern('log') ? 'log' : 'blame', r => {
    if (r.vcs !== 'git') return historyError('Not a Git history request');
    return kind === intern('log') ? openLog(r) : openBlame(r, captured.src, captured.line);
  });
  return startHistory(cur(), kind === intern('log') ? 'log' : 'blame', false, false);
});
L.D('%git-log-state', '', 'Whether the issued log is reading, exhausted, or has another page.', () => {
  const why = Ed.proc.refusal();
  if (why) signal('process-error', why);
  const g = logOf(cur()).log;
  return intern(g.reading ? 'reading' : g.more ? 'more' : 'end');
});
L.D<SchemeProcedure>('%git-history-start!', 'KIND ACTION', 'Begin a new background pull for the selected history display.', ([kind, op]) => {
  if (kind !== intern('log') && kind !== intern('blame') || op !== intern('refresh') && op !== intern('next'))
    return historyError('Unknown Git history request');
  return startHistory(cur(), kind === intern('log') ? 'log' : 'blame', op === intern('next'), false);
});

/* ---------- the time machine ---------- */
/* A file's revisions, newest first: each commit of HEAD's history that changed it (renames followed, a deletion
   left out), the file's path in that commit, its author, author day and subject. */
interface GitTimeRev { oid: string; path: string; author: string; date: string; subject: string }
/* A time machine buffer's state: FILE (absolute, its true name) is PATH in REPO; its revisions (null until read),
   the one shown (-1: none yet) and the one asked for, the read that wins, and where point goes in the first one
   shown (the line and column point was on in the file). */
interface GitTime { repo: VcRepo; src: EdBuffer; file: string; path: string; revs: GitTimeRev[] | null; at: number; want: number; seq: number; line: number; col: number; children: Set<EdProc>; ver: number }
const timeMachines = new WeakMap<EdBuffer, GitTime>();
const timeOf = (b: EdBuffer) => timeMachines.get(b) || signal('user-error', 'Not a git time machine buffer') as never;
const timeMode = 'git-timemachine-mode';
/* Whether B is still T's preview, as the host last wrote it: live, its time machine T, the mode on, not edited since. */
const timeOwned = (b: EdBuffer, t: GitTime) => timeMachines.get(b) === t && E.buffers.includes(b) && b.ver === t.ver &&
  Ed.minorOn(b, Ed.minorModes.get(timeMode)!);
Ed.defineMinorMode({ name: timeMode, lighter: ' Timemachine', keymap: new Ed.Keymap(timeMode + '-map'), pretty: 'Git time machine',
  doc: 'Toggle git-timemachine-mode, on in a buffer git-timemachine made: p and n (C-k and C-j) show the file\'s older and newer revision, point kept on its line, q leaves. The state is git-timemachine-enabled.' });

/* `git log -z --name-only` of the revisions: each entry `\x01OID`, author, day and subject, then a newline and
   the file's name in that commit (a merge's too, its diff against its first parent), each ended by a NUL.
   Anything else is refused. */
function readRevs(out: string): GitTimeRev[] {
  const t = out.split('\0'), revs: GitTimeRev[] = [];
  let i = 0;
  for (; i + 4 < t.length; i += 5) {
    const h = /^\x01([0-9a-f]{40,64})$/.exec(t[i]), name = t[i + 4];
    if (!h || !/^\n[^]/.test(name)) break;
    revs.push({ oid: h[1], author: t[i + 1], date: t[i + 2], subject: t[i + 3], path: name.slice(1) });
  }
  if (i !== t.length - 1 || t[i]) signal('process-error', `git log printed a line Edwin cannot read: ${shown(t.slice(i).join(' ')).slice(0, 200)}`);
  return revs;
}

/* The note B shows in place of a revision: while its revisions are read, or why none is shown. */
function timeNote(b: EdBuffer, text: string) {
  b.text = `(${text})\n`; b.modified = false; Ed.clearUndo(b); b.pt = 0;
  const t = timeMachines.get(b);
  if (t) t.ver = b.ver;
  Ed.scheduleRender();
}

/* Show revision K of B's file, read in the background: point on the line, and column, it was on in the
   revision shown before (on the file's line in the first), as near as the revision has one. A read asked for
   later wins; a buffer killed meanwhile is left. */
async function timeShow(b: EdBuffer, k: number) {
  const t = timeOf(b), rev = t.revs![k], seq = ++t.seq, live = () => seq === t.seq && timeOwned(b, t);
  try {
    /* the hash first: a path with a leading - is no option; cat-file runs no filter or textconv */
    const x = await timeRead(t, ['cat-file', 'blob', `${rev.oid}:${rev.path}`]);
    if (x.error || x.timedOut || x.truncated) failed(x, 'git cat-file');
    if (x.code !== 0) signal('process-error', `${shown(rev.path)} at ${rev.oid.slice(0, 8)} not read: ${reason(x)} (see *vc-process*)`);
    if (!live()) return;
    let line = t.line, col = t.col;
    if (t.at >= 0) { const w = E.sel && E.sel.buffer === b ? null : Ed.windowFor(b), pt = w ? w.pt : b.pt; line = lineNoB(b, pt); col = pt - lineStartB(b, line); }
    b.text = x.out; b.modified = false; Ed.clearUndo(b);
    t.ver = b.ver;
    const s = lineStartB(b, Math.max(1, Math.min(line, Ed.lineCountB(b))));
    b.pt = Math.min(s + col, Ed.eol(b.rope, s));
    if (H.clampPoint) H.clampPoint(b);   // in Normal state, on the last character, as evil keeps it
    for (const w of Ed.windowList()) if (w.buffer === b && w !== E.sel) w.pt = b.pt;
    t.at = k;
    Ed.scheduleRender();
    const said = L.call('git-timemachine-revision-message', [timeRow(t, k), t.revs!.length]);
    if (typeof said !== 'string' || said.length > 4096) return signal('wrong-type-argument', 'git-timemachine-revision-message: expected a string of at most 4096 characters', said);
    if (live() && t.at === k) Ed.message(said);
  } catch (e) {
    if (live()) {
      t.want = t.at;
      if (t.at < 0) timeNote(b, 'the revision could not be read: see *vc-process*');
    }
    throw e;
  }
}

/* Read B's revisions, in the background, then show the newest. */
async function timeLoad(b: EdBuffer) {
  const t = timeOf(b), seq = ++t.seq, live = () => seq === t.seq && timeOwned(b, t);
  try {
    const x = await timeRead(t, ['log', '--no-color', '--encoding=UTF-8', '--format=%x01%H%x00%an%x00%as%x00%s', '-z', '--name-only', '--follow', '--diff-filter=d', '--diff-merges=first-parent',
      '--', `:(literal)${t.path}`]);
    if (x.error || x.timedOut || x.truncated) failed(x, 'git log');
    if (x.code !== 0) signal('process-error', `No revisions of ${shown(t.path)}: ${reason(x)} (see *vc-process*)`);
    const revs = readRevs(x.out);
    if (!live()) return;
    t.revs = revs;
    if (!revs.length) { timeNote(b, `${shown(t.path)} has no committed revision`); signal('user-error', `${shown(t.path)} has no committed revision`); }
  } catch (e) {
    if (live() && !t.revs) timeNote(b, 'the revisions could not be read: see *vc-process*');
    throw e;
  }
  t.want = 0;
  await timeShow(b, 0);
}

/* Git's reads for T, each ended when its buffer is killed or its time machine started over: one started meanwhile
   is ended as soon as it has started. */
async function timeRead(t: GitTime, args: string[]): Promise<EdProcResult> {
  const out: string[] = [], err: string[] = [];
  const p = await Vc.start(t.repo, args, { ...READ, lossy: true, onOut: s => out.push(s), onErr: s => err.push(s) });
  t.children.add(p);
  try {
    if (!E.buffers.some(b => timeMachines.get(b) === t)) p.kill('KILL');
    try { p.closeStdin(); }
    catch (e) { p.kill('KILL'); await p.exit.catch(() => {}); throw e; }
    return { ...await p.exit, out: out.join(''), err: err.join('') };
  } finally { t.children.delete(p); }
}
const timeEnd = (b: EdBuffer) => {
  const t = timeMachines.get(b);
  if (t) { timeMachines.delete(b); for (const p of t.children) p.kill('KILL'); }
};
const beforeTimeKill = H.bufferKilled;
H.bufferKilled = b => { timeEnd(b); beforeTimeKill?.(b); };

/* Revision K for Scheme: display strings only, each bounded; Scheme names a revision by its index alone. */
const TIME_FIELD = 1024;
const timeRow = (t: GitTime, k: number) => {
  const r = t.revs![k], cut = (s: string, limit = TIME_FIELD) => shown(s).slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
  return [k, cut(r.path), r.oid.slice(0, 8), cut(r.date, 32), cut(r.author), cut(r.subject)];
};
const timeIndex = (t: GitTime, k: SchemeValue) =>
  Number.isInteger(k) && (k as number) >= 0 && (k as number) < t.revs!.length ? k as number : signal('args-out-of-range', 'Not a revision of this time machine', k);
L.D('%git-timemachine-state', '', 'The time machine of the current buffer: #(COUNT WANT), COUNT #f while its revisions are read; #f for another buffer.', () => {
  const t = timeMachines.get(cur());
  return t ? [t.revs ? t.revs.length : false, t.want] : false;
});
L.D('%git-timemachine-show!', 'INDEX', 'Read and show revision INDEX of the current time machine in the background, point kept on its line.', ([k]: SchemeValue[]) => {
  const b = cur(), t = timeOf(b);
  if (!t.revs) return signal('user-error', 'Still reading the revisions');
  t.want = timeIndex(t, k);
  void timeShow(b, t.want).catch(Ed.reportError);
  return false;
});
L.D('%git-timemachine-source', '', 'The live buffer of the file the current time machine shows, or #f.', () => {
  const t = timeOf(cur()), visits = (x: EdBuffer) => !!x.file && !x.gitView && !H.remoteFiles?.isPath(x.file) && truename(x.file) === t.file;
  return (E.buffers.includes(t.src) && visits(t.src) ? t.src : E.buffers.find(visits)) ?? false;
});

/* Show the file the current buffer visits as it was committed, in `*git-timemachine: PATH*` in this window:
   its newest revision first, read in the background, point on the line point was on. The file is taken by its
   true name. Run again from the file, its time machine starts over. */
function openTime(): false {
  const why = Ed.proc.refusal();
  if (why) signal('process-error', why);
  const src = cur(), visited = src.gitView ? null : src.file;
  if (!visited || !visited.startsWith('/')) signal('user-error', `${shown(src.name)} visits no file: git-timemachine shows a file's revisions`);
  if (H.remoteFiles?.isPath(visited)) signal('user-error', 'Git time machine is not available for SSH files');
  const file = truename(visited!);
  const dir = file.slice(0, file.lastIndexOf('/')) || '/', r = Vc.repo(dir, 'git');
  if (!r) signal('user-error', `Not in a git repository: ${shown(dir)}`);
  const path = file.slice(r!.root === '/' ? 1 : r!.root.length + 1), line = lineNoB(src, src.pt);
  const t: GitTime = { repo: r!, src, file, path, revs: null, at: -1, want: -1, seq: 0, line, col: src.pt - lineStartB(src, line), children: new Set(), ver: -1 };
  /* a preview repurposed since is the user's now: its time machine ends there */
  for (const x of E.buffers) { const o = timeMachines.get(x); if (o?.file === file && !timeOwned(x, o)) timeEnd(x); }
  let b = E.buffers.find(x => timeMachines.get(x)?.file === file);
  if (!b) {
    const name = `*git-timemachine: ${shown(path)}*`;
    b = Ed.getBufferCreate(Ed.getBuffer(name) ? L.call('generate-new-buffer-name', [name]) as string : name);
    /* the file's mode for its faces, set as a name sets it: no mode hook runs on a revision */
    b.mode = Ed.modeFor(file); b.readOnly = true; b.evilState = 'normal';
    const was = E.current; E.current = b;
    try { L.call(timeMode, [1]); } finally { E.current = was; }
  }
  timeEnd(b);
  timeMachines.set(b, t);
  timeNote(b, `reading the revisions of ${shown(path)}…`);
  Ed.setWindowBuffer(b);
  void timeLoad(b).catch(Ed.reportError);
  return false;
}

L.D('%git-timemachine-open!', '', 'Show the newest committed revision of the file the current buffer visits in its time machine buffer, read in the background.', () => openTime());

/* ---------- staging ---------- */
/* What s, u or x acts on: a Visual selection (left first), whose changed lines are picked and which must lie
   within one hunk, else the row at point (on a hunk's line, the whole hunk). Null where there is nothing. */
interface GitTarget extends GitAt { lines?: number[] }
function target(b: EdBuffer): GitTarget | null {
  const v = statusOf(b);
  checkedDisplay(b); // Includes a Visual selection, which does not go through here().
  if (EvilCore.stateOf(b) === 'visual') {
    // visualRange exits to Normal, then we go to Motion. Allow exactly these
    // transitions, not a selection entered and left by one of their hooks.
    const origin = indexOrigin(b, v, b.keyModeVersion + 2), [s, e] = EvilCore.visualRange(b, true);
    EvilCore.setState(b, 'motion');
    origin.check(); // Visual-exit and motion-entry hooks may replace the view or move point.
    const from = lineNoB(b, s) - 1, to = lineNoB(b, Math.max(s, e - 1));
    if (to - from > 8192) signal('user-error', 'Selection exceeds 8192 diff lines');
    const rows = v.rows.slice(from, to), first = rows.length ? rows[0].at : undefined;
    if (!first || first.hunk === undefined || rows.some(r => !r.at || r.at.file !== first.file || r.at.hunk !== first.hunk))
      signal('user-error', 'The selection must lie within one hunk');
    return { part: first!.part, file: first!.file, hunk: first!.hunk, lines: rows.filter(r => r.at!.line !== undefined).map(r => r.at!.line!) };
  }
  return here(b).row?.at || null;
}

/* The names of FILES (with WITHORIG, a rename's or copy's old name too) as git's literal pathspecs, so a name
   with `*` or `:(...)` names that file alone. Display-only spellings are never given back to Git. */
function pathspecs(files: GitFile[], withOrig: boolean): string[] {
  const out: string[] = [];
  for (const f of files) for (const p of withOrig && f.orig !== null ? [f.orig, f.path] : [f.path]) {
    if (displayOnlyPath(p)) signal('user-error', `${pathLabel(p)}: its name is not UTF-8 or could not be verified losslessly; use a terminal`);
    out.push(':(literal)' + p);
  }
  return out;
}

/* The patch of what T picks of its part's diff (the whole part, a file, a hunk or the selected lines), for
   `git apply` forwards or, REVERSE, with --reverse. Null when the pick holds no change. */
function patchOf(v: GitStatus, t: GitTarget, files: GitFile[], reverse: boolean): string | null {
  const diffs: VcDiffFile[] = [], picks: VcDiffPick[] = [];
  for (const f of files) {
    if (!f.diff || f.diff.notUtf8) signal('user-error', `${shown(f.path)}: its diff is not read (${v.model.notes[t.part as 'unstaged' | 'staged'] || 'it has none'}); use a terminal`);
    const k = diffs.length;
    diffs.push(f.diff!);
    picks.push(t.hunk === undefined ? { file: k } : t.lines ? { file: k, hunk: t.hunk, lines: t.lines } : { file: k, hunk: t.hunk });
  }
  return VcDiff.patch(diffs, picks, reverse);
}

const STALE_STATUS = 'Git status changed or could not be verified; nothing was written. Review the refreshed status and try again';
function staleStatus(): never {
  return signal('user-error', STALE_STATUS) as never;
}

/* The untracked paths the status read under FILES, untracked rows: what git clean deletes */
function untrackedUnder(m: GitModel, files: GitFile[]): string[] {
  const roots = new Set(files.map(f => f.path)), paths: string[] = [];
  for (const path of m.untrackedPaths ?? []) {
    if (roots.has(path)) paths.push(path);
    else for (let k = path.indexOf('/'); k >= 0; k = path.indexOf('/', k + 1)) {
      if (roots.has(path.slice(0, k + 1))) { paths.push(path); break; }
    }
  }
  return paths;
}

/* Freeze the selected paths and their preimages before asking. At the runner's write boundary,
   compare only those paths, using full diffs as well for anything shown as a patch: git apply
   can match a hunk at a different offset, and a matching index alone says nothing about the work tree. */
function checkPreimages(v: GitStatus, part: GitPart, files: GitFile[], whole = true): (repo?: VcRepo) => Promise<void> {
  const m = v.model, specs = pathspecs(files, true), untracked = part === 'untracked';
  if (!m.indexRevision || !specs.length || untracked && !m.untrackedPaths) staleStatus();
  const paths = new Set(untracked ? untrackedUnder(m, files) : filePaths(files)), roots = untracked ? new Set(files.map(f => f.path)) : null;
  if (!paths.size) staleStatus();
  for (const p of paths) {
    // ls-files leaves a nested worktree as an opaque directory. Its listing
    // identifies the directory, not the inner HEAD that add would stage.
    if (roots && p.endsWith('/')) signal('user-error', 'Git did not enumerate this untracked directory; use a terminal to act on it');
    if (!m.places.get(p)) staleStatus();
  }
  const withDiff = files.some(f => f.diff);
  if (part === 'unstaged' && files.some(f => f.gitlink && !f.diff)) staleStatus();
  return async (repo = v.repo) => {
    const [listed, status, diff, same] = await Promise.all([
      whole ? matchedPaths(repo, specs, true) : null,
      readStatus(repo, specs),
      withDiff ? readDiff(repo, part === 'staged' ? ['diff', '--cached'] : ['diff'], [], false, specs, files.length === 1 ? files[0].diff! : undefined) : null,
      whole ? Ed.worktreeIndexMatches(repo, m.indexRevision) : true,
    ]);
    if (!same || status.oid !== m.oid || status.ref !== m.ref ||
        whole && (!listed || listed.some(path => !paths.has(path)))) staleStatus();
    await statusPlaces(repo, paths, m.places, true);
    if (roots) {
      if (!listed || listed.length !== paths.size || !status.untracked.length ||
          status.untracked.some(f => !roots.has(f.path) && !paths.has(f.path)) ||
          status.staged.length || status.unstaged.length || status.unmerged.length) staleStatus();
      return;
    }
    if (PARTS.some(k => status[k].some(f => !paths.has(f.path) || f.orig !== null && !paths.has(f.orig)))) staleStatus();
    const actual = status[part];
    if (diff) {
      if (diff.files.some(f => f.oldPath !== null && !paths.has(f.oldPath) || f.newPath !== null && !paths.has(f.newPath))) staleStatus();
      attachDiffs(actual, diff.files);
    }
    const byPath = new Map(actual.map(f => [f.path, f]));
    for (const f of files) {
      const g = byPath.get(f.path);
      if (!g || f.orig !== g.orig || f.record !== g.record || f.diff && f.diff.text !== g.diff?.text) staleStatus();
    }
  };
}

/* File, section, hunk and Visual commands freeze the same published location
   before Scheme can suspend. A failed hunk never falls back to a file edit. */
function indexOrigin(b: EdBuffer, v: GitStatus, keyMode = b.keyModeVersion) {
  const win = E.sel, frame = E.frame ?? E.implicit, ver = b.ver, { row, col, line } = here(b), m = v.model, seq = v.seq;
  if (!win) return staleStatus();
  const binding = win.displayBinding, tab = frame.tab;
  const sameRow = Ed.trackBufferRow(b, win, b.pt - col, lineStartB(b, line + 1));
  const active = () => {
    const o = ownedViews.get(b);
    return !!o && o.view === v && ownsView(b, o);
  };
  const live = () => b.ver === ver && v.seq === seq && v.model === m && active();
  return { origin: b, win, frame, live, active, check() {
    if ((E.frame ?? E.implicit) !== frame || frame.sel !== win || win.displayBinding !== binding || win.buffer !== b ||
        E.current !== b || frame.tab !== tab || !live() || b.keyModeVersion !== keyMode || !sameRow() || here(b).row !== row) staleStatus();
  } };
}
function indexPick(operation: EdIndexOperation, b: EdBuffer, v: GitStatus, t: GitTarget, command: boolean, pressed = false): SchemeValue {
  const m = v.model, f = t.file, at = indexOrigin(b, v), ver = b.ver;
  if (!f?.diff || !m.indexRevision || t.part !== (operation === 'stage' ? 'unstaged' : 'staged')) return staleStatus();
  const files = [f];
  const range = t.lines?.length ? ` (hunk ${t.hunk! + 1}, diff lines ${t.lines[0] + 1}–${t.lines[t.lines.length - 1] + 1})` : '';
  return Ed.issueWorktreeApply({ operation, repo: v.repo, ...at, path: f.path,
    file: f.diff, revision: m.indexRevision, hunk: t.hunk, pressed,
    question: `${operation === 'stage' ? 'Stage' : 'Unstage'} ${named(v, t)}${range}?`,
    diffRevision: JSON.stringify([t.part, m.oid, m.indexRevision, m.places.get(f.path)?.key, f.orig && m.places.get(f.orig)?.key]),
    installed: command ? async installed => {
      if (!at.active() || deferStatusRefresh(v)) return;
      if (at.live()) await refreshSelectedStatus(b, v, { before: m, target: t, installed }, ++v.seq, ver);
      else await refresh(b); // The write outlived its rows; never use their narrower refresh.
    } : undefined,
    review: command ? async () => { if (at.live()) await refresh(b); } : undefined,
    verify: checkPreimages(v, t.part, files, false), patch: () => patchOf(v, t, files, operation === 'unstage'),
  });
}
function indexOperation(op: SchemeValue): EdIndexOperation {
  const why = Ed.proc.refusal(); if (why) signal('process-error', why);
  if (op === intern('stage')) return 'stage';
  if (op === intern('unstage')) return 'unstage';
  return signal('user-error', 'Expected stage or unstage');
}
Ed.captureWorktreeApply = op => {
  const operation = indexOperation(op), b = cur(), v = statusOf(b), t = target(b);
  if (!t) return signal('user-error', 'No diff at point');
  return indexPick(operation, b, v, t, false);
};

/* git ARGS in V's repository, a write, with INPUT on its standard input; signals when it fails. */
async function git(v: GitStatus, args: string[], beforeWrite: () => Promise<void>, input?: string) {
  const x = await Vc.run(v.repo, args, { timeout: 120000, maxBytes: 1024 * 1024, lossy: true, input, beforeWrite });
  if (x.code !== 0 || x.error || x.timedOut) failed(x, `git ${args[0]}`);
}
/* Do not fix the selected whitespace or let context match it loosely, regardless of apply.* settings. */
const applyArgs = (...flags: string[]) => ['apply', ...flags, '--whitespace=nowarn', '--no-ignore-whitespace'];

/* What T names, for a message: the selected lines, a hunk, a file or a whole part. */
function named(v: GitStatus, t: GitTarget): string {
  const n = t.file ? 1 : v.model[t.part].length, what = t.file ? pathPair(t.file.path, t.file.orig) : `${n} file${n === 1 ? '' : 's'}`;
  if (t.lines) return `the selected lines of ${what}`;
  if (t.hunk !== undefined) return `this hunk of ${what}`;
  return t.part === 'untracked' ? `untracked ${what}` : `the ${t.part} changes to ${what}`;
}

/* An install receipt is minted from the held lock descriptor and the bytes
   copied by this transaction. Never advance the rest of the inventory to a
   revision looked up by pathname after the lock was released: it could be a
   different writer's. Unchanged rows also keep their original path and diff
   witnesses; even after our own transition every action verifies those anew. */
interface HunkInstall { before: GitModel; target: GitTarget; installed: string | null }

class FileSelection { __print() { return '#<git-file-selection>'; } }
const fileSelections = new WeakMap<FileSelection, { operation: EdIndexOperation; check(): void; run(): Promise<boolean> }>();
L.D('%git-index-request', 'OPERATION', 'Capture the current status action, including a Visual range, before deferring it.', ([op]: SchemeValue[]) => {
  const operation = indexOperation(op), b = cur(), v = statusOf(b), typed = Ed.takeFreshKey();
  /* The device key that ran git-status-stage or -unstage here is the user's consent to a hunk or lines; anything else
     (Scheme, a macro, a command of the user's own) is asked about. */
  const pressed = typed?.command === intern('git-status-' + operation) && typed.buffer === b && typed.ver === b.ver && typed.pt === b.pt;
  const t = target(b);
  if (!t) return false;
  const applicable = (operation === 'unstage') === (t.part === 'staged');
  if (applicable && t.hunk !== undefined) return [intern('hunk'), indexPick(operation, b, v, t, true, pressed)];
  const at = indexOrigin(b, v), key = new FileSelection();
  fileSelections.set(key, { operation, check: at.check, async run() {
    const check = () => Ed.withCommandFrame(at.frame, at.check);
    let written = false;
    try {
      if (!applicable) return false; // Review an already-staged/not-staged row without granting a write.
      const files = t.file ? [t.file] : v.model[t.part], specs = pathspecs(files, operation === 'unstage');
      const verify = checkPreimages(v, t.part, files);
      await git(v, operation === 'stage' ? ['add', '--', ...specs] : ['reset', '-q', '--', ...specs],
        async () => { check(); await verify(); check(); });
      written = true;
      return true;
    } finally { if (at.live() || written && at.active()) await refresh(b); }
  } });
  return [intern('files'), key];
});
Ed.blockingEditorPrimitive('%git-apply-files!', 'SELECTION OPERATION', 'Run the host-granted whole-file or section edit for this issued row.', async ([key, op]) => {
  const operation = indexOperation(op), action = key instanceof FileSelection && fileSelections.get(key);
  if (!action || action.operation !== operation) return staleStatus();
  action.check();
  fileSelections.delete(key as FileSelection); return action.run();
});

/* UTF-8 byte order (Git's path order) is Unicode scalar order, not UTF-16
   code-unit order for names containing supplementary characters. */
function gitPathOrder(a: string, b: string) {
  for (let i = 0, end = Math.min(a.length, b.length); i < end; i++)
    if (a.charCodeAt(i) !== b.charCodeAt(i)) return a.codePointAt(i)! - b.codePointAt(i)!;
  return a.length - b.length;
}

async function refreshSelectedStatus(b: EdBuffer, v: GitStatus, delta: HunkInstall, seq: number, ver: number, index = delta.installed): Promise<void> {
  const { before, target, installed } = delta, file = target.file!, r = v.repo;
  const live = () => E.buffers.includes(b) && b.ver === ver && v.seq === seq && statusOf(b) === v && v.model === before;
  if (!live()) return;
  const changed = () => signal('user-error', 'The selected change was installed, but Git status changed; refresh with g r') as never;
  if (!index || !installed) return changed();
  const files = [file], paths = new Set(filePaths(files)), specs = pathspecs(files, true);
  const checkPaths = () => {
    for (const p of paths) {
      const was = before.places.get(p);
      if (!was || statusPlace(r, p)?.key !== was.key) changed();
    }
  };
  checkPaths();
  const parts = ['unstaged', 'staged'] as const;
  const readPatch = (k: typeof parts[number]) => readDiff(r, k === 'staged' ? ['diff', '--cached'] : ['diff'], [], false, specs);
  // Start known necessary patches with the scoped porcelain, not in another
  // configuration/child wave. Its actual records, never the prediction, decide
  // the rows. For ambiguous changes (partial lines, rename, cancellation)
  // wait for porcelain rather than launching a diff of a possibly clean side.
  const from = target.part, to = from === 'staged' ? 'unstaged' : 'staged';
  const other = before[to].find(f => f.path === file.path), diff = file.diff!;
  const simple = diff.status === 'modified' && file.orig === null && (!other || other.diff?.status === 'modified');
  // With the whole ordinary patch moved, the residual opposite diff is
  // HEAD vs worktree. The modified file's full-index header identifies that
  // worktree blob; porcelain identifies its HEAD blob regardless of offsets.
  const whole = !target.lines && diff.hunks.length === 1;
  const work = simple && whole && other && (from === 'staged' ? other : file).diff?.header
    .find(l => l.startsWith('index '))?.match(/^index [0-9a-f]+\.\.([0-9a-f]+)(?: |$)/)?.[1];
  const need = (k: typeof parts[number]) => simple && (k === from ? diff.hunks.length > 1 : !other || work && work !== file.record.split(' ', 7)[6]);
  const [st, ...early] = await Promise.all([readStatus(r, specs), ...parts.map(k => need(k) ? readPatch(k) : null)] as const);
  if (st.oid !== before.oid || st.ref !== before.ref ||
      PARTS.some(k => st[k].some(f => !paths.has(f.path) || f.orig !== null && !paths.has(f.orig)))) changed();
  const m = { ...before, inventory: null, indexRevision: index, notes: { ...before.notes } };
  if (st.untracked.length || before.untracked.some(f => paths.has(f.path)))
    m.untrackedPaths = before.untrackedPaths?.filter(p => !paths.has(p)).concat(st.untracked.map(f => f.path)) ?? null;
  await Promise.all(parts.map(async (k, i) => {
    if (!st[k].length) return;
    const patch = early[i] ?? await readPatch(k);
    attachDiffs(st[k], patch.files);
    if (patch.note) m.notes[k] = patch.note;
  }));
  checkPaths();
  if (!live()) return;
  const retained = new Map<GitFile, StatusLine>();
  for (const line of v.display.lines) {
    const f = line.fact.extra?.at?.file;
    if (f && !paths.has(f.path)) retained.set(f, line);
  }
  // Only rebuild parts that gained/lost one of the checked paths. Preserve
  // all other file objects (the private authorities that their rows reference).
  for (const k of PARTS) {
    if (!st[k].length && !before[k].some(f => paths.has(f.path))) continue;
    const part = m[k] = before[k].filter(f => !paths.has(f.path));
    for (const f of st[k]) {
      const at = part.findIndex(other => gitPathOrder(other.path, f.path) > 0);
      part.splice(at < 0 ? part.length : at, 0, f);
    }
  }
  // An index-only content edit leaves grep's worktree TODOs alone. A path
  // becoming tracked/untracked can change their membership; don't run a
  // repository-wide grep or keep actionable marks under a misleading count.
  if (diff.status !== 'modified' && !before.todoNote && !v.display.more) {
    if (before.todoCount > before.todos.length) {
      // The hidden suffix has no per-path counts or replacement rows.
      m.todos = []; m.todoCount = 0; m.todoNote = 'refresh Git status to update the truncated TODO list';
    } else {
      const others = before.todos.filter(t => !paths.has(t.path));
      const todo = st.untracked.length === paths.size ? { todos: [], count: 0, note: null } : await readTodos(r, specs);
      m.todoNote = todo.note; m.todoCount = others.length + todo.count;
      m.todos = others.concat(todo.todos).sort((a, b) => gitPathOrder(a.path, b.path) || a.line - b.line).slice(0, TODO_MAX);
      checkPaths();
    }
  }
  let loaded = 0;
  visible: for (const k of PARTS) for (const f of m[k]) {
    if (!paths.has(f.path) && !retained.has(f)) break visible;
    loaded++;
  }
  // The checked writer requests core.splitIndex=false. Verify that result,
  // rather than assuming it: Git reports the actual base and HEAD together.
  // If Git produced a split index anyway, reacquire *only this path* under
  // the newly witnessed base before any rows can be published.
  let base: string | undefined;
  const verify = async (repo: VcRepo) => {
    const [x, ref] = await Promise.all([
      Vc.run(repo, ['rev-parse', '--path-format=absolute', '--shared-index-path', '--verify', '--quiet', '--end-of-options', 'HEAD^{commit}'], READ),
      statusRef(repo),
    ]);
    if (ref !== before.ref) changed();
    if (badRead(x) || x.code !== (before.oid ? 0 : 1)) changed();
    const lines = x.out ? x.out.replace(/\n$/, '').split('\n') : [];
    if (before.oid && lines.pop() !== before.oid || lines.length > 1) changed();
    const actual = await Ed.worktreeIndexRevision(repo, { before: installed, path: lines[0] ?? '' });
    if (actual === index) return;
    if (index === installed && actual?.startsWith(installed + '|')) { base = actual; throw split; }
    changed();
  };
  const split = {};
  try { await refreshStatus(b, v, seq, { model: m, retained, loaded, verify }); }
  catch (e) {
    if (e !== split || !base) throw e;
    await refreshSelectedStatus(b, v, delta, seq, ver, base);
  }
}

/* ---------- committing: kinds of the write interface ----------
   c c, c a, c w and c f are Scheme (scm/worktree-git.scm). git-commit (an option: new, amend or reword) opens the
   host's message buffer from its plan, and only a fresh C-c C-c there gives the message, on git commit -F -'s
   standard input; git-commit-fixup takes a commit target and runs git commit --fixup=OID in the background. A plan
   reads HEAD (the ref it names, as git holds it, and its commit) and the merge, cherry-pick, revert or rebase in
   progress, by git's own files; its witness reads them again before the message buffer opens and right before git
   runs, and anything changed is stale. Amending or rewording a commit a remote-tracking ref (or the upstream) has
   asks first, fresh; a commit that became known to be published meanwhile is stale. A fixup of a revision typed in
   the minibuffer asks, naming the commit it resolved to. git commit has no compare-and-swap of HEAD: after it, the
   new commit's parents and HEAD's ref are checked against what the witness read. A commit's hooks may run a whole
   test suite and print as much as they like (git sends what they print to its error output): a commit has no bound
   on its output, which would kill it partway, only a time; kept of it are the head of its output (git's `[main
   1234567] Subject` line comes first) and the tail of its error output (why it failed comes last). */
const COMMIT_TIMEOUT = 600000, COMMIT_KEPT = 64 * 1024;
type CommitMode = 'new' | 'amend' | 'reword';
const COMMIT_KEYS: Record<CommitMode | 'fixup', string> = { new: 'c c', amend: 'c a', reword: 'c w', fixup: 'c f' };
const COMMIT_PAST: Record<CommitMode | 'fixup', string> = { new: 'committed', amend: 'amended', reword: 'reworded', fixup: 'committed' };
/* The message of a commit git did not take, by repository root, mode and HEAD: the next plan of that mode there
   starts from it, until its buffer opens. The last KEPT_MESSAGES are kept, the oldest let go. */
const kept = new Map<string, string>(), KEPT_MESSAGES = 16;

/* git ARGS in R, a write whose hooks may print much (a merge, cherry-pick, revert or rebase step): no bound on its
   output, only a time, and kept of it the head of its output and the tail of its error output, as of a commit.
   KEEPMESSAGE and EDIT as Vc.run has them. */
async function runLong(r: VcRepo, args: string[], opts: Pick<VcRunOptions, 'keepMessage' | 'edit' | 'beforeWrite'> = {}): Promise<EdProcResult> {
  let out = '', err = '';
  const p = await Vc.start(r, args, {
    timeout: COMMIT_TIMEOUT, lossy: true, ...opts,
    onOut: s => { if (out.length < COMMIT_KEPT) out += s; },
    onErr: s => { err += s; if (err.length > 2 * COMMIT_KEPT) err = err.slice(-COMMIT_KEPT); },
  });
  try { p.closeStdin(); } catch (e) { p.kill('KILL'); throw e; }
  return { ...await p.exit, out, err };
}

/* Read REPO, refusing what git would refuse before anything is written: a conflict left, nothing staged (a
   commit, a fixup), no commit yet (amend, reword, fixup). */
async function ready(r: VcRepo, mode: CommitMode | 'fixup'): Promise<GitStatusData> {
  const m = await readStatus(r); // Eligibility needs porcelain, not a paged display or an index-edit receipt.
  if (m.unmerged.length) signal('user-error', `${m.unmerged.length} conflicted file${m.unmerged.length === 1 ? '' : 's'}: resolve and stage ${m.unmerged.length === 1 ? 'it' : 'them'} first`);
  if (mode !== 'new' && m.oid === null) signal('user-error', 'No commit yet: nothing to ' + (mode === 'fixup' ? 'fix up' : mode));
  if ((mode === 'new' || mode === 'fixup') && !m.staged.length) signal('user-error', 'Nothing staged: stage changes with s first');
  return m;
}
/* HEAD as a commit's plan and its witness read it: the ref it names as git holds it (bytes, null when detached),
   its commit (null on an unborn branch), the merge, cherry-pick or revert in progress (also behind a stopped
   rebase) and the rebase or am in progress, each by git's own files; KEY compares them all. */
interface CommitHead { rawRef: string | null; oid: string | null; op: GitSeqOp | null; heads: string[]; key: string }
async function commitHead(r: VcRepo): Promise<CommitHead> {
  const state = await gitStatePaths(r);
  const [rawRef, oid, seq, rebase, heads] = await Promise.all([statusRef(r), resolve(r, 'HEAD'), readSeq(r, false, state, true), readSeq(r, true, state), mergeHeads(r, state)]);
  const op = seq?.op ?? null;
  return { rawRef, oid, op, heads, key: JSON.stringify([rawRef, oid, op, seq?.current?.oid ?? null, rebase?.op ?? null, heads]) };
}
/* The commits MERGE_HEAD lists, in order: the parents after HEAD a commit concluding the merge has. A line that is
   not a full hash refuses, as git would. */
async function mergeHeads(r: VcRepo, [, , , , mh]: string[]): Promise<string[]> {
  const files = Ed.host.files, file = mh.startsWith('/') ? mh : join(r.root, mh);
  if (!files?.readRegularTextAsync) {
    if (!files?.tree?.entry(file)) return [];
    return signal('user-error', 'Cannot inspect Git metadata without bounded asynchronous file reads') as never;
  }
  const text = await files.readRegularTextAsync(file, 64 << 10);
  if (text === null) return [];
  const heads = text.split('\n').filter(l => l);
  if (!heads.every(h => OID.test(h))) signal('user-error', 'MERGE_HEAD is not a list of commits: conclude the merge with git in a terminal');
  return heads;
}
/* The parents of the commit OID, in order. */
async function parentsOf(r: VcRepo, oid: string): Promise<string[]> {
  const x = await Vc.run(r, ['log', '-1', '--format=%P', oid, '--'], READ);
  if (x.code !== 0 || badRead(x)) failed(x, 'git log');
  return x.out.trim() ? x.out.trim().split(' ') : [];
}
/* The ref that shows OID published, as known locally without contacting a remote: a remote-tracking ref holding it,
   else the upstream of the branch REF names when it holds it; null when none does. */
async function publishedIn(r: VcRepo, ref: string | null, oid: string): Promise<string | null> {
  const refs = await Vc.run(r, ['for-each-ref', '--count=1', '--contains=' + oid, '--format=%(refname)', 'refs/remotes'], { ...READ, lossy: true });
  if (refs.code !== 0 || badRead(refs)) failed(refs, 'git for-each-ref');
  const first = refs.out.split('\n')[0];
  if (first) return publishedName(first);
  const branch = ref?.startsWith('refs/heads/') ? ref.slice(11) : null;
  const up = branch !== null ? await upstreamOf(r, branch) : null;
  if (!up) return null;
  /* read lossily, a name with U+FFFD may be another ref's: it is neither resolved nor named */
  publishedName(up.tracking);
  const upstream = await resolve(r, up.tracking);
  if (!upstream) return null;
  const x = await Vc.run(r, ['merge-base', '--is-ancestor', oid, upstream], READ);
  if (badRead(x) || x.code !== 0 && x.code !== 1) failed(x, 'git merge-base');
  return x.code === 0 ? shortRef(up.tracking) : null;
}
/* A ref name read lossily as it may be named in a question: one holding U+FFFD (a byte that is not UTF-8, or the
   character itself) could name another ref, and is refused. */
function publishedName(ref: string): string {
  if (ref.includes('\ufffd'))
    signal('user-error', `Not rewritten: ${whole(ref)}, a ref that may have the commit, has a name that is not UTF-8 (or holds U+FFFD), so no question can name it; git commit --amend in a terminal rewrites it`);
  return shortRef(ref);
}
/* The comment lines under a message: what it is for, the operation it concludes, and, but for a reword, the staged
   files it takes. */
function template(r: VcRepo, m: GitStatusData, mode: CommitMode, head: string, op: GitSeqOp | null): string {
  const on = m.branch !== null ? `on branch ${shown(m.branch)}` : 'on a detached HEAD';
  const lines = [
    mode === 'new' ? `Committing ${on} in ${shown(r.root)}.` : `${mode === 'amend' ? 'Amending' : 'Rewording'} ${head} ${on} in ${shown(r.root)}.`,
    'C-c C-c commits, C-c C-k aborts. Lines starting with # are left out.',
  ];
  if (op === 'merge' || op === 'cherry-pick' || op === 'revert') lines.push(`It concludes the ${op} in progress.`);
  if (mode === 'reword') lines.push('Only the message changes: the staged changes stay staged, and no hook runs.');
  else if (m.staged.length) {
    lines.push('', mode === 'amend' ? 'Staged changes it takes as well:' : 'Changes to be committed:');
    for (const f of m.staged) lines.push(`\t${(f.label + ':').padEnd(12)}${pathPair(f.path, f.orig)}`);
  }
  return lines.map(l => (l ? '# ' + l : '#')).join('\n').replace(/^# \t/gm, '#\t') + '\n';
}
/* What a failed commit printed last on its error output (a hook's reason comes last), for the outcome. */
function lastError(x: EdProcResult): string {
  const ls = x.err.split('\n').map(l => l.trim()).filter(l => l);
  return ls.length ? ': ' + shown(ls[ls.length - 1]).slice(0, 200) : '';
}
/* git commit's end X, HEAD read by the witness as BEFORE: done when HEAD names the same ref and the new commit's
   parents are PARENTS (an amend's, the old commit's) or start with the commit HEAD was at (a new commit, a merge's
   too); unknown when HEAD moved otherwise as git started, or when git failed but HEAD moved. A failure git did not
   explain itself (exit 1, no `error:` or `fatal:` line of its own, not "nothing to commit") in a trusted project,
   whose hooks run, is a hook's refusal: rejected. Any failure says HEAD is unchanged only once it is read so. */
async function committed(r: VcRepo, x: EdProcResult, before: CommitHead, parents: string[] | null, mode: CommitMode | 'fixup', message: string): Promise<EdProcResult | VcWriteOutcome> {
  if (ended(x)) return x;
  const now = await commitHead(r), at = (h: CommitHead) => h.oid ? h.oid.slice(0, 7) : 'no commit';
  const kept = mode === 'fixup' ? '' : `; the message is kept for the next ${COMMIT_KEYS[mode]}`;
  if (x.code !== 0) {
    const why = `exit ${x.code}`;
    if (now.rawRef !== before.rawRef || now.oid !== before.oid)
      return { kind: 'unknown', text: `git commit failed (${why})${lastError(x)}, but HEAD moved meanwhile (it is at ${at(now)}, not ${at(before)}): git log shows what was written (see *vc-process*)` };
    const own = /^(error|fatal): /m.test(x.err), nothing = /^(nothing (added )?to commit|no changes added to commit)/m.test(x.out);
    if (x.code === 1 && !own && !nothing && mode !== 'reword' && await Vc.hooked(r, 'commit'))
      return { kind: 'rejected', text: `A hook refused the commit${lastError(x)}; HEAD unchanged${kept} (see *vc-process*)` };
    return { kind: 'failed', text: `git commit failed (${why})${lastError(x)}; HEAD unchanged${kept} (see *vc-process*)` };
  }
  const line = x.out.split('\n').find(s => /^\[.+\] /.test(s)), said = line ? shown(line) : 'Committed';
  const got = now.oid ? await parentsOf(r, now.oid) : null;
  const planned = parents ?? (before.oid === null ? [] : [before.oid, ...before.heads]);
  /* an amend or a reword replaced the commit the witness read: the ref's previous value, as its reflog has it */
  const replaced = async () => {
    const ref = before.rawRef === null ? 'HEAD' : refText(before.rawRef);
    if (ref === null) return false;
    const y = await Vc.run(r, ['rev-parse', `${ref}@{1}`, `${ref}@{0}`], READ);
    return !badRead(y) && y.code === 0 && y.out === `${before.oid}\n${now.oid}\n`;
  };
  if (now.rawRef !== before.rawRef || got === null || got.join(' ') !== planned.join(' ') || parents && !await replaced())
    return { kind: 'unknown', text: `${said}, but HEAD may have moved as git commit started: it is at ${at(now)}, which was not made ${parents ? `in place of ${at(before)}` : `on ${at(before)}`} as planned; git reflog shows where it was` };
  const stored = await storedMessage(r, now.oid!);
  if (stored !== null && stored !== message)
    return { kind: 'done', text: `${said}; git stored another message than ${mode === 'fixup' ? 'git\'s fixup! line' : 'the one written'}: a hook changed it (git show shows it)` };
  return { kind: 'done', text: said };
}
/* The message of commit OID as git stored it: what follows its header. */
async function storedMessage(r: VcRepo, oid: string): Promise<string | null> {
  const x = await Vc.run(r, ['cat-file', 'commit', oid], { ...READ, lossy: true });
  const at = x.out.indexOf('\n\n');
  return x.code !== 0 || badRead(x) || at < 0 ? null : x.out.slice(at + 2);
}
const headMoved = (mode: CommitMode | 'fixup') =>
  `HEAD changed since ${COMMIT_KEYS[mode]} read it (a commit, a checkout, or a merge, cherry-pick, revert or rebase begun or ended); nothing ${COMMIT_PAST[mode]}`;
/* HEAD read and refused where git would not commit as planned: a branch name that is not UTF-8 (it is named in the
   message and the question), a merge, cherry-pick or revert in progress for an amend, a reword or a fixup. */
async function commitStart(r: VcRepo, m: GitStatusData, mode: CommitMode | 'fixup'): Promise<{ before: CommitHead; ref: string | null }> {
  const before = await commitHead(r);
  if (before.rawRef !== m.ref || before.oid !== m.oid) isStale(headMoved(mode));
  const ref = before.rawRef === null ? null : refText(before.rawRef);
  if (before.rawRef !== null && ref === null)
    signal('user-error', `Not ${COMMIT_PAST[mode]}: the name of the branch HEAD is on is not UTF-8; commit with git in a terminal`);
  if (mode !== 'new' && before.op && before.op !== 'rebase' && before.op !== 'am')
    signal('user-error', `Not ${COMMIT_PAST[mode]}: a ${before.op} is in progress; c c concludes it, ${ABORTS[before.op]} aborts it`);
  return { before, ref };
}

/* c c, c a and c w: the message written in the host's buffer `*git-commit: NAME*`, a new commit's empty, an amend's
   or a reword's the commit's own (or what git did not take last time), on git commit -F -'s standard input, as
   written: it is cleaned already, and the repository's commit.cleanup or core.commentChar must not clean it again.
   A reword is the message alone: --only with no paths leaves the staged changes out, and it runs no hook, trusted
   or not (hooks: false), so none can replace the message (prepare-commit-msg runs despite --no-verify). The commit needs no row of the view: a view read again while the message is
   written does not refuse it; its witness checks HEAD. */
const commitKind: VcWriteOp = { backend: 'git', operands: [], async prepare(r, _targets, options) {
  const mode = options.length === 1 && options[0] instanceof L.Sym && ['new', 'amend', 'reword'].includes(options[0].name)
    ? options[0].name as CommitMode : signal('user-error', 'git-commit: not the options it takes') as never;
  const m = await ready(r, mode), { before, ref } = await commitStart(r, m, mode);
  let head = '', text = '\n', parents: string[] | null = null, published: string | null = null, question: string | undefined;
  if (before.oid !== null && mode !== 'new') {
    const x = await Vc.run(r, ['log', '-1', '--format=%P%x00%h %s%x00%B', before.oid, '--'], READ);
    if (x.code !== 0 || badRead(x)) failed(x, 'git log');
    const [p, summary, ...body] = x.out.split('\0');
    if (summary === undefined || !body.length) signal('process-error', 'Git did not identify the commit to rewrite');
    parents = p.trim() ? p.trim().split(' ') : [];
    head = shown(summary); text = body.join('\0').replace(/\n+$/, '') + '\n';
    published = await publishedIn(r, ref, before.oid);
    if (published !== null) {
      question = `${mode === 'amend' ? 'Amend' : 'Reword'} published commit ${await questioned(r, before.oid)} (it is in ${whole(published)})?`;
      if (question.length > QUESTION_LENGTH)
        signal('user-error', `Not ${COMMIT_PAST[mode]}: the commit is published, and its subject is too long to ask about whole; git commit --amend in a terminal rewrites it`);
    }
  }
  const key = `${r.root}\0${mode}\0${before.rawRef ?? ''}\0${before.oid}`;
  const args = mode === 'new' ? ['commit', '--cleanup=verbatim', '-F', '-'] : mode === 'amend' ? ['commit', '--amend', '--cleanup=verbatim', '-F', '-']
    : ['commit', '--amend', '--only', '--no-verify', '--cleanup=verbatim', '-F', '-'];
  return { class: question ? 'destructive' : 'plain', question, name: 'git commit', save: mode === 'reword' ? undefined : 'committing',
    refresh: () => refreshViews(r),
    message: {
      name: `*git-commit: ${repoName(r)}*`, text: (kept.get(key) ?? text) + '\n' + template(r, m, mode, head, before.op), comment: '#', rowless: true, fresh: true,
      keep: msg => {
        kept.delete(key);
        if (msg === null) return;
        kept.set(key, msg);
        if (kept.size > KEPT_MESSAGES) kept.delete(kept.keys().next().value!);
      },
      check: msg => { if (msg.includes('\0')) signal('user-error', 'git takes no NUL character in a commit message: remove it, then finish'); },
    },
    async witness() {
      if (mode !== 'new' && published === null) {
        const now = await publishedIn(r, ref, before.oid!);
        if (now !== null) isStale(`${before.oid!.slice(0, 7)} is now known to be published (it is in ${shown(now)}); nothing ${COMMIT_PAST[mode]}: ${COMMIT_KEYS[mode]} again asks first`);
      }
      if ((await commitHead(r)).key !== before.key) isStale(headMoved(mode));
      return true;
    },
    async run(child, msg) {
      const x = await child(args, { timeout: COMMIT_TIMEOUT, lossy: true, kept: COMMIT_KEPT, input: msg, ...(mode === 'reword' ? { hooks: false as const } : {}) });
      return committed(r, x, before, parents, mode, msg!);
    } };
} };
/* c f: the staged changes committed as `fixup! SUBJECT` of a commit in HEAD's history, for git rebase --autosquash,
   in the background (its hooks may take long). The commit c f's reader took from the line at point (picked) is taken
   as it is; any other is asked about, the question naming the commit (and what was typed, if it was typed). */
const fixupKind: VcWriteOp = { backend: 'git', operands: ['commit'], async prepare(r, [t], options) {
  takes(options, '', 'git-commit-fixup');
  const oid = OID.test(t.value) && await resolve(r, t.value) === t.value ? t.value : signal('user-error', `Not a commit: ${shown(t.label)}`) as never;
  const m = await ready(r, 'fixup'), { before } = await commitStart(r, m, 'fixup');
  const x = await Vc.run(r, ['merge-base', '--is-ancestor', oid, before.oid!], READ);
  if (badRead(x) || x.code !== 0 && x.code !== 1) failed(x, 'git merge-base');
  if (x.code === 1) signal('user-error', `Not committed: ${await described(r, oid)} is not in HEAD's history, so git rebase --autosquash would not fix it up`);
  /* asked unless c f's reader took it from the line at point: a target issued any other way (typed at a prompt,
     the row vc-write-target gives, another command's reader) is named in the question */
  let question: string | undefined;
  if (!t.picked) {
    question = `Commit the staged changes as a fixup of ${await questioned(r, oid)}${t.typed === undefined ? '' : `, the commit ${whole(t.typed)} names`}?`;
    if (question.length > QUESTION_LENGTH)
      signal('user-error', `Not committed: naming the commit${t.typed === undefined ? '' : ' and what was typed'} whole makes the question longer than ${QUESTION_LENGTH} characters; c f on the commit's line in the log fixes it up`);
  }
  const subject = await Vc.run(r, ['log', '-1', '--format=%s', oid, '--'], { ...READ, lossy: true });
  if (subject.code !== 0 || badRead(subject)) failed(subject, 'git log');
  return { class: question ? 'destructive' : 'plain', question, name: 'git commit --fixup', save: 'committing', background: true,
    refresh: () => refreshViews(r),
    async witness() {
      if ((await commitHead(r)).key !== before.key) isStale(headMoved('fixup'));
      return true;
    },
    async run(child) {
      const x = await child(['commit', '--cleanup=whitespace', '--fixup=' + oid], { timeout: COMMIT_TIMEOUT, lossy: true, kept: COMMIT_KEPT });
      return committed(r, x, before, null, 'fixup', `fixup! ${subject.out.replace(/\n$/, '')}\n`);
    } };
} };

/* ---------- branches, checkout, reset, stash and tags ---------- */
/* Each of these writes: so long at most (a checkout of a large tree), and so much output (its list of files). */
const WRITE = { timeout: 120000, maxBytes: MAX_BYTES, lossy: true };
const JJ_HISTORY = 'jj has its own commands for its changes and bookmarks; SPC g G\'s status buffer works on its git repository';

const firstLine = (s: string) => shown(s.split('\n').find(l => l.trim()) || '').trim();
/* NAMES for a message: the first five, then how many more. */
const listed = (names: string[]) => names.slice(0, 5).map(pathLabel).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');
/* git's reason for a failure: its first `error:` or `fatal:` line, without the prefix. */
function reason(x: EdProcResult): string {
  const ls = (x.err + '\n' + x.out).split('\n'), i = ls.findIndex(s => /^(error|fatal): /.test(s));
  if (i < 0) return `exit ${x.code}`;
  /* a sentence git goes on with on indented lines (not a list after a colon) */
  let l = ls[i];
  for (let j = i + 1; j < ls.length && /^[ \t]+\S/.test(ls[j]) && !/:$/.test(ls[i]); j++) l += ' ' + ls[j].trim();
  /* a URL in it shown as a question shows one: no user info, query or fragment (a credential may be there) */
  l = l.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s'"/@]*@/g, '$1').replace(/(:\/\/[^\s'"?#]*)[?#][^\s'"]*/g, '$1');
  return shown(l.replace(/^(error|fatal): /, '')).slice(0, 500);
}
/* What git refused to overwrite, as it says it: the files of the local changes or the untracked files in the way.
   Null when that is not why it failed. */
function inTheWay(x: EdProcResult): string | null {
  const m = /(Your local changes to the following files|The following untracked working tree files) would be (overwritten|removed) by \w+:\n((?:(?:\t| {2}).*(?:\n|$))+)/.exec(x.err);
  if (!m) return null;
  const files = m[3].split('\n').map(l => l.trim()).filter(l => l);
  return m[1].startsWith('Your')
    ? `your local changes to ${listed(files)} would be overwritten; commit or stash them (z z) first`
    : `the untracked ${listed(files)} would be ${m[2]}; move ${files.length === 1 ? 'it' : 'them'} away first`;
}
/* Raise git's failure X, WHAT saying what was not done. */
function refused(x: EdProcResult, what: string): never {
  const way = inTheWay(x);
  if (way) return signal('user-error', `${what}: ${way}`) as never;
  return signal('process-error', `${what}: ${reason(x)} (see *vc-process*)`) as never;
}
/* What a switch said besides where HEAD is now: the local changes it carried, the commits it left on no branch. */
function carried(x: EdProcResult): string {
  let s = '';
  const kept = x.out.split('\n').filter(l => /^[A-Z]\t/.test(l)).length;
  if (kept) s += `; local changes kept in ${kept} file${kept === 1 ? '' : 's'}`;
  const left = /you are leaving (\d+) commits? behind/.exec(x.err.replace(/\s+/g, ' '));
  if (left) {
    const n = +left[1], tip = /^ {2}([0-9a-f]{7,}) (.*)$/m.exec(x.err);
    s += `; ${n} commit${n === 1 ? '' : 's'} left on no branch${tip ? `, the last ${tip[1]} ${shown(tip[2])}` : ''} (b n there names ${n === 1 ? 'it' : 'them'})`;
  }
  return s;
}

/* R's refs, from for-each-ref (a read): the local branches with the commit each is at, the remote branches (but
   their HEAD) and the tags, by their short names. A name that is not UTF-8, holds a control character or starts
   with `-` is left out: it is never given back to git. */
interface GitRefs { heads: Map<string, string>; remotes: string[]; tags: string[] }
async function readRefs(r: VcRepo): Promise<GitRefs> {
  const x = await Vc.run(r, ['for-each-ref', '--format=%(objectname)%00%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'], { ...READ, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git for-each-ref');
  const refs: GitRefs = { heads: new Map(), remotes: [], tags: [] };
  for (const l of x.out.split('\n')) {
    const [oid, ref] = l.split('\0');
    if (!ref || /[\u0000-\u001f\u007f�]/.test(ref)) continue;
    const [, kind, name] = /^refs\/(heads|remotes|tags)\/(.*)$/.exec(ref) || [];
    if (!name || name.startsWith('-')) continue;
    if (kind === 'heads') refs.heads.set(name, oid);
    else if (kind === 'tags') refs.tags.push(name);
    else if (!name.endsWith('/HEAD')) refs.remotes.push(name);
  }
  return refs;
}
const refNames = (refs: GitRefs) => [
  ...Array.from(refs.heads.keys(), n => `refs/heads/${n}`),
  ...refs.remotes.map(n => `refs/remotes/${n}`), ...refs.tags.map(n => `refs/tags/${n}`),
];
const shortRef = (ref: string) => ref.replace(/^refs\/(?:heads|remotes|tags)\//, '');
/* Keep convenient short input, but do not let Git silently choose one of several offered refs. */
function namedRef(refs: GitRefs, rev: string): string | undefined {
  const names = refNames(refs);
  if (names.includes(rev)) return rev;
  const matches = names.filter(n => shortRef(n) === rev);
  if (matches.length > 1) signal('user-error', `Ambiguous revision ${shown(rev)}: choose a fully qualified ref`);
  return matches[0];
}
/* The full ref that HEAD points to, with no second dereference; null only when detached. */
/* The ref HEAD (or the symbolic ref NAME) names; null when it is not symbolic. */
async function symbolicHead(r: VcRepo, name = 'HEAD'): Promise<string | null> {
  const x = await Vc.run(r, ['symbolic-ref', '--quiet', '--no-recurse', name], READ);
  if (x.code === 1 && !badRead(x)) return null;
  if (x.code !== 0 || badRead(x)) failed(x, 'git symbolic-ref');
  return x.out.replace(/\n$/, '');
}
async function currentBranch(r: VcRepo): Promise<string | null> {
  const ref = await symbolicHead(r);
  return ref?.startsWith('refs/heads/') ? ref.slice(11) : null;
}
/* Native operations may outlive the displayed page. Capture only the action
   of the checked row at issue, not a row number to resolve after Git replies. */
type HistoryPlace = Pick<GitRow, 'commit' | 'stash'>;
function historyPlace(b: EdBuffer): HistoryPlace {
  const row = b.gitView ? here(b).row : undefined;
  return row?.stash ? { stash: { ...row.stash } } : { commit: row?.show };
}
/* A local branch at the issued commit (one but CURRENT when there are several), else the commit. */
async function revAt(r: VcRepo, { commit: rev }: HistoryPlace, refs: GitRefs, current: string | null): Promise<string | undefined> {
  if (!rev) return undefined;
  const oid = await resolve(r, rev);
  if (!oid) return undefined;
  const names = [...refs.heads].filter(([, o]) => o === oid).map(([n]) => n);
  return names.find(n => n !== current) ?? names[0] ?? rev;
}
/* A revision or a name read at PROMPT, completed from CANDS, DEF first (what RET gives on an empty input; a full
   hash shown by its first 7 digits); with REQUIRE, one of CANDS. '' when nothing is typed and there is no
   default. */
async function ask(prompt: string, cands: string[], def?: string, require = false): Promise<string> {
  const list = def === undefined ? cands : [def, ...cands.filter(c => c !== def)];
  const p = def === undefined ? `${prompt}: ` : `${prompt} (${shown(OID.test(def) ? def.slice(0, 7) : shortRef(def))}): `;
  return (await Ed.readMini(p, '', list.length ? () => list : null, { def, require, kind: 'git-rev', keepOrder: true, noIndex: true })).trim();
}
/* REV, typed or offered, as the full hash of its commit; refused when it names none. */
async function commitOf(r: VcRepo, rev: string): Promise<string> {
  if (!rev) signal('user-error', 'No revision given');
  return (await resolve(r, rev)) || signal('user-error', `Not a commit: ${shown(rev)}`) as never;
}
/* OID as a message names it: its short hash and subject. */
async function described(r: VcRepo, oid: string): Promise<string> {
  const [c] = await readLog(r, ['--max-count=1', oid]);
  return c ? `${c.hash} ${shown(c.subject)}` : oid.slice(0, 7);
}
/* NAME as a new branch's or tag's, refused unless git takes it as it is typed: check-ref-format (a read) finds
   it valid and expands nothing in it (`@{-1}`, the branch before). */
async function newName(r: VcRepo, kind: 'branch' | 'tag', name: string): Promise<string> {
  if (!name) signal('user-error', `No ${kind} name given`);
  if (new TextEncoder().encode(name).length > 255) signal('user-error', `Not a valid ${kind} name: longer than 255 bytes`);
  const x = name.startsWith('-') ? null : await Vc.run(r, kind === 'branch' ? ['check-ref-format', '--branch', name] : ['check-ref-format', 'refs/tags/' + name], { ...READ, lossy: true });
  if (!x || x.code !== 0 || kind === 'branch' && x.out.trim() !== name) signal('user-error', `Not a valid ${kind} name: ${shown(name)}`);
  return name;
}

/* The untracked or ignored files a hard reset to OID would overwrite, which git does without a word: those at a
   path OID tracks, under one (a directory where OID has a file), or at a directory of one (a file where OID has a
   directory). ls-files names a wholly untracked directory with a trailing / (and not at all one standing where the
   index has a file, which diff calls deleted): the files of those a path of OID is in are read one by one. A
   directory named is lost whole. Reads only. */
async function overwritten(r: VcRepo, oid: string) {
  const list = async (args: string[], what: string) => {
    const x = await Vc.run(r, args, { ...READ, rawStdout: true, lossy: true });
    if (x.code !== 0 || badRead(x)) failed(x, what);
    return x.out.split('\0').filter(p => p);
  };
  const [target, others, deleted] = await Promise.all([
    list(['ls-tree', '-r', '-z', '--name-only', '--full-tree', oid], 'git ls-tree'),
    list(['ls-files', '-z', '--others', '--directory', '--no-empty-directory', '--full-name'], 'git ls-files'),
    list(['diff', '--name-only', '-z', '--diff-filter=D'], 'git diff'),
  ]);
  const files = new Set(target), dirs = new Set<string>();   // OID's files, and its directories (each with a /)
  for (const p of target) for (let k = p.indexOf('/'); k >= 0; k = p.indexOf('/', k + 1)) dirs.add(p.slice(0, k + 1));
  /* whether OID has a file at path P (a directory's ends in /) or at a directory P is in */
  const under = (p: string) => { for (let k = p.indexOf('/'); k >= 0 && k < p.length - 1; k = p.indexOf('/', k + 1)) if (files.has(p.slice(0, k))) return true; return files.has(p.replace(/\/$/, '')); };
  const lost = new Set<string>(), read: string[] = [];
  /* Match and deduplicate raw bytes. Only directory pathspecs are decoded; a name
     that cannot round-trip as UTF-8 is reported whole, never passed back to Git. */
  const toRead = (d: string) => { const name = gitPath(d); if (name.isWellFormed()) read.push(name); else lost.add(d); };
  for (const p of others) {
    if (under(p) || (!p.endsWith('/') && dirs.has(p + '/'))) lost.add(p);
    else if (p.endsWith('/') && dirs.has(p)) toRead(p);
  }
  for (const p of deleted) if (under(p) || dirs.has(p + '/')) toRead(p + '/');
  /* ls-files does not look into a nested repository and lists it as a directory (its / kept): one a path of OID
     is in is named whole. */
  if (read.length) for (const p of await list(['ls-files', '-z', '--others', '--full-name', '--', ...read.map(d => ':(top,literal)' + d)], 'git ls-files')) if (under(p) || dirs.has(p.endsWith('/') ? p : p + '/')) lost.add(p);
  const paths = [...lost].sort(), dirsLost = paths.filter(p => p.endsWith('/') && gitPath(p).isWellFormed());
  /* LOST names a directory by its label; FILES lists what is in it instead, to be witnessed file by file. A nested
     repository is listed again as itself (its / kept), so it stays, as does a name that is not UTF-8. */
  const filesLost = dirsLost.length ? await list(['ls-files', '-z', '--others', '--full-name', '--',
    ...dirsLost.map(p => ':(top,literal)' + gitPath(p))], 'git ls-files') : [];
  return { lost: paths, files: [...new Set([...paths.filter(p => !dirsLost.includes(p)), ...filesLost])].sort() };
}
/* The files git left in conflict. */
async function conflicted(r: VcRepo): Promise<string[]> {
  const x = await Vc.run(r, ['diff', '--name-only', '--diff-filter=U', '-z'], { ...READ, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git diff');
  return x.out.split('\0').filter(p => p);
}
/* The files staged in R: the index differing from HEAD. */
async function stagedFiles(r: VcRepo): Promise<string[]> {
  const x = await Vc.run(r, ['diff', '--cached', '--name-only', '-z'], { ...READ, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git diff');
  return x.out.split('\0').filter(p => p);
}
/* Whether stash S carries staged changes: the tree of its index commit (its second parent) differs from its
   base's (its first). */
async function stashHasIndex(r: VcRepo, s: GitStash): Promise<boolean> {
  const tree = async (parent: number) => {   // --verify takes one revision, and it alone keeps --end-of-options out of the output
    const x = await Vc.run(r, ['rev-parse', '--verify', '--end-of-options', `${s.oid}^${parent}^{tree}`], { ...READ, lossy: true });
    const hash = x.out.trim();
    if (x.code !== 0 || badRead(x) || !OID.test(hash)) failed(x, 'git rev-parse');
    return hash;
  };
  return await tree(1) !== await tree(2);
}
/* Refused while a conflict is left (git would say only `could not write index`): WHAT names what is not done. */
async function unmerged(r: VcRepo, what: string) {
  const files = await conflicted(r);
  if (files.length) signal('user-error', `${what}: ${listed(files)} ${files.length === 1 ? 'is' : 'are'} in conflict; resolve and stage ${files.length === 1 ? 'it' : 'them'} (s) first`);
}

/* ---------- checkout, branches, stashes and tags: kinds of the write interface ----------
   The commands are Scheme (scm/worktree-git.scm). %git-ref-read reads in the minibuffer what each acts on, with the
   prompts and defaults the native commands had, and gives it back as targets of the view (a ref, a commit, a stash)
   and options (a new name, a stash message, a switch); vc-write-prepare plans the kind on them (src/vc-write.ts), a
   new name checked again there. A plan reads HEAD and what it acts on; its witness reads them again right before
   each child, and anything changed is stale, nothing done. A branch or a tag is deleted by update-ref -d with the
   commit it was at, so one moved since is not deleted; a stash is named by its commit, its position checked against
   that commit right before git runs. Deleting an unmerged branch or a tag, dropping or popping a stash ask the
   host's question, which only a fresh key answers. */

/* Host text named whole in a question: each control, format (bidi, zero-width) and separator character escaped,
   and each backslash, nothing cut, so two different names never read the same. */
const whole = (s: string) => Array.from(s, c => c === '\\' ? '\\\\' : /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(c) ? `\\u{${c.codePointAt(0)!.toString(16)}}` : c).join('');
/* vc-write.ts's bound on a question: a kind that can say what to do instead refuses a longer one itself. */
const QUESTION_LENGTH = 512;
const isStale = (text: string): never => { throw new L.SchemeError('vc-write-stale', text, []); };
const ended = (x: EdProcResult) => !!(x.error || x.timedOut || x.signal || x.truncated || x.stdoutComplete === false);
/* git's failure X of WHAT: the files in the way when that is why, else its reason. */
const gitFailed = (x: EdProcResult, what: string): VcWriteOutcome =>
  ({ kind: 'failed', text: `${what}: ${inTheWay(x) ?? `${reason(x)} (see *vc-process*)`}` });
/* HEAD (the ref it names and its commit) and the raw objects REFS are at (AT, in their order): what a plan's witness
   compares, as KEY. */
interface RefState { key: string; head: string | null; at: (string | null)[] }
async function refState(r: VcRepo, refs: string[]): Promise<RefState> {
  const [name, head, ...at] = await Promise.all([symbolicHead(r), resolve(r, 'HEAD'), ...refs.map(ref => resolve(r, ref, false))]);
  return { key: JSON.stringify([name, head, at]), head, at };
}
/* The options a kind takes, by SHAPE (s text, b boolean). */
function takes(options: SchemeValue[], shape: string, kind: string): (string | boolean)[] {
  if (options.length !== shape.length || options.some((x, i) => typeof x !== (shape[i] === 's' ? 'string' : 'boolean')))
    signal('user-error', `${kind}: not the options it takes`);
  return options as (string | boolean)[];
}
/* A ref target's full name, one under PREFIX. */
function refUnder(t: VcWriteOperand, prefix: string): string {
  if (t.kind !== 'ref' || !t.value.startsWith(prefix) || t.value.length === prefix.length || /[\u0000-\u001f\u007f�]/.test(t.value))
    signal('user-error', `Not a ${prefix === 'refs/heads/' ? 'branch' : prefix === 'refs/tags/' ? 'tag' : 'ref'}: ${shown(t.label)}`);
  return t.value;
}
/* The commit a ref or commit target is at; refused when it names none. */
async function startOf(r: VcRepo, t: VcWriteOperand, what: string): Promise<string> {
  if (t.kind === 'commit') return OID.test(t.value) ? t.value : signal('user-error', `Not a commit: ${shown(t.label)}`) as never;
  return (await resolve(r, refUnder(t, 'refs/'))) || signal('user-error', `Not a ${what}: ${shown(t.label)}`) as never;
}
/* A plain or asking plan whose witness is refState of REFS as it was, read when the plan was made (BEFORE, when the
   kind read it itself to take what it runs on from it). */
async function refPlan(r: VcRepo, name: string, refs: string[], changed: string,
  run: (child: VcWriteChild) => Promise<EdProcResult | VcWriteOutcome>, question?: string, before?: RefState): Promise<VcWritePrepared> {
  const key = (before ?? await refState(r, refs)).key;
  return { class: question ? 'destructive' : 'plain', question, name, refresh: () => refreshViews(r),
    witness: async () => ((await refState(r, refs)).key === key) || isStale(changed), run };
}
/* Whether git takes the main worktree of the repository whose common directory is COMMON as bare, so that it has
   nothing checked out: core.bare as git reads that directory's config (includes followed). Unreadable is refused. */
async function bareMain(r: VcRepo, common: string): Promise<boolean> {
  const x = await Vc.run(r, ['config', '--file', common + '/config', '--includes', '--type=bool', '--get', 'core.bare'], READ);
  if (x.code === 1 && !badRead(x)) return false;
  if (x.code !== 0 || badRead(x) || !/^(true|false)\n?$/.test(x.out))
    signal('user-error', `Cannot tell whether the repository is bare: ${reason(x)}; nothing deleted`);
  return x.out.startsWith('true');
}
/* git's own bound on a chain of symbolic refs */
const SYMREF_DEPTH = 5;
/* Where the branch REF is in use, as git branch -d refuses to delete it there: the branch a worktree has checked
   out (its HEAD, and each ref of a chain of symbolic refs from there), or the branch a worktree's rebase (its
   update-refs too) or bisect is on; null when nowhere. A worktree whose directory is gone still counts, as for
   git; the main worktree of a bare repository has nothing checked out. The worktrees are found from git's files in
   the repository's common directory (reads run git against an isolated copy of it, which has no worktrees): each
   HEAD file, and, in a reftable repository, where every HEAD file is git's stub, what git in that worktree says.
   The chain is followed by git in that worktree, whose own refs (refs/worktree/) it may name. Anything that cannot
   be read is refused. */
async function branchInUse(r: VcRepo, ref: string): Promise<string | null> {
  const scope = Vc.worktreeScopeOf?.(r), common = scope?.commonDir, files = Ed.host.files;
  if (!common || !files?.tree) return signal('user-error', 'Cannot inspect Git metadata without the repository\'s checked directories') as never;
  const tree = files.tree;
  const read = async (p: string, limit: number) => files.readRegularTextAsync ? files.readRegularTextAsync(p, limit) : files.readRegular(p, limit);
  const lines = async (p: string) => ((await read(p, 1 << 20)) ?? '').split('\n').map(l => l.trim());
  /* the main worktree's administrative directory is the common one; a linked worktree's is under worktrees/; ROOT
     is the worktree's directory, null when git's files do not say it */
  const dirs: { dir: string; root: () => Promise<string | null> }[] = [];
  if (!await bareMain(r, common)) dirs.push({ dir: common, root: async () => /\/\.git$/.test(common) ? common.slice(0, -5) : null });
  if (tree.entry(common + '/worktrees')?.kind === 'dir') {
    const ids = tree.names(common + '/worktrees', 1025);
    if (ids.length > 1024) signal('user-error', 'Too many worktrees to check the branch against');
    for (const id of ids) {
      const dir = `${common}/worktrees/${id}`;
      dirs.push({ dir, root: async () => (await lines(dir + '/gitdir'))[0]?.replace(/\/\.git$/, '') || null });
    }
  }
  for (const { dir, root } of dirs) {
    const where = async () => shown((await root()) ?? `the worktree ${dir.slice(common.length + 11)}`);
    const unknown = async (): Promise<never> => signal('user-error', `Cannot tell what ${await where()} has checked out; nothing deleted`) as never;
    const [head, merge, apply, updates, bisect] = await Promise.all([lines(dir + '/HEAD'), lines(dir + '/rebase-merge/head-name'),
      lines(dir + '/rebase-apply/head-name'), lines(dir + '/rebase-merge/update-refs'), lines(dir + '/BISECT_START')]);
    /* git in that worktree (this one, or another by its directory), null when its directory is gone */
    const path = dir === scope.gitDir ? null : await root();
    const there: VcRepo | null = dir === scope.gitDir ? r : path && tree.entry(path + '/.git') ? { vcs: 'git', root: path } : null;
    const symbolic = async (name: string) => {
      if (there === r) return symbolicHead(r, name);
      /* a worktree whose directory is gone: a ref of the common store is read here; its own refs cannot be */
      if (!there) return /^refs\/(worktree|bisect|rewritten)\//.test(name) || name === 'HEAD' ? unknown() : symbolicHead(r, name);
      try { return await symbolicHead(there, name); } catch { return unknown(); }
    };
    let at: string | null;
    /* reftable: HEAD is in the ref storage, read by git in that worktree */
    if (head[0] === 'ref: refs/heads/.invalid') at = await symbolic('HEAD');
    else if (/^ref: refs\/\S+$/.test(head[0])) at = head[0].slice(5);
    else if (/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(head[0])) at = null;
    else return unknown();
    for (let n = 0; at; n++) {
      if (at === ref) return `checked out in ${await where()}`;
      if (n === SYMREF_DEPTH || !at.startsWith('refs/')) return unknown();
      at = await symbolic(at);
    }
    if (merge[0] === ref || apply[0] === ref || updates.includes(ref)) return 'being rebased in a worktree (git worktree list shows them)';
    if (bisect[0] === ref || bisect[0] === ref.slice(11)) return 'being bisected in a worktree (git worktree list shows them)';
  }
  return null;
}
/* Read every Git status and log view of R again. */
async function refreshViews(r: VcRepo) {
  for (const s of buffersOf(r, 'status')) await refresh(s).catch(Ed.reportError);
  for (const l of buffersOf(r, 'log')) refreshHistory(l);
}
/* What a switch says when it worked: where HEAD is now, and what it carried. */
async function switched(r: VcRepo, x: EdProcResult, branch: string | null, oid: string): Promise<string> {
  if (branch === null) return `HEAD detached at ${await described(r, oid)}` + carried(x);
  const said = /^(Switched to branch '.*'|Already on '.*')$/m.exec(x.err);
  return (said ? shown(said[1]) : `On branch ${shown(branch)}`) + carried(x);
}

/* b b: a local branch becomes HEAD; anything else (a remote branch, a tag, a commit) is checked out detached at the
   commit it was at, as magit-checkout does: the commit of the object the witness checks the ref is still at. Local
   changes are carried as git carries them; a checkout that would overwrite one is git's refusal, failed, never
   forced. */
const checkoutKind: VcWriteOp = { backend: 'git', operands: [['ref', 'commit']], async prepare(r, [t], options) {
  takes(options, '', 'git-checkout');
  const refs = t.kind === 'ref' ? [refUnder(t, 'refs/')] : [], before = await refState(r, refs);
  const oid = t.kind === 'commit' ? await startOf(r, t, 'branch or commit')
    : before.at[0] && await resolve(r, before.at[0]) || signal('user-error', `Not a branch or commit: ${shown(t.label)}`) as never;
  const branch = t.kind === 'ref' && t.value.startsWith('refs/heads/') ? t.value.slice(11) : null;
  const args = branch !== null ? ['switch', '--no-overwrite-ignore', '--no-guess', '--end-of-options', branch] : ['switch', '--no-overwrite-ignore', '--detach', oid];
  return refPlan(r, 'git switch', refs, 'HEAD or what is checked out changed since it was read; nothing checked out', async child => {
    const x = await child(args, WRITE);
    if (ended(x)) return x;
    if (x.code !== 0) return gitFailed(x, 'Not checked out');
    return { kind: 'done', text: await switched(r, x, branch, oid) };
  }, undefined, before);
} };
/* b c and b n: a new branch starting at a ref or a commit, checked out with SWITCH. A ref's name is given to git as
   it is, so a remote branch becomes the new branch's upstream (git's branch.autoSetupMerge); a commit as its hash. */
const branchCreateKind: VcWriteOp = { backend: 'git', operands: [['ref', 'commit']], async prepare(r, [t], options) {
  const [given, swap] = takes(options, 'sb', 'git-branch-create') as [string, boolean];
  const name = await newName(r, 'branch', given), oid = await startOf(r, t, 'commit'), at = t.kind === 'ref' ? t.value : oid;
  const args = swap ? ['switch', '--no-overwrite-ignore', '-c', name, '--end-of-options', at] : ['branch', '--end-of-options', name, at];
  return refPlan(r, swap ? 'git switch -c' : 'git branch', [...t.kind === 'ref' ? [t.value] : [], 'refs/heads/' + name], 'HEAD or the start changed since it was read; no branch created', async child => {
    const x = await child(args, WRITE);
    if (ended(x)) return x;
    if (x.code !== 0) return gitFailed(x, 'No branch created');
    const where = await described(r, oid);
    return { kind: 'done', text: swap ? `Switched to a new branch ${shown(name)} at ${where}` + carried(x) : `Branch ${shown(name)} created at ${where}` };
  });
} };
/* b m: a local branch renamed. */
const branchRenameKind: VcWriteOp = { backend: 'git', operands: ['ref'], async prepare(r, [t], options) {
  const ref = refUnder(t, 'refs/heads/'), old = ref.slice(11), [given] = takes(options, 's', 'git-branch-rename') as [string];
  const name = await newName(r, 'branch', given);
  if (!await resolve(r, ref, false)) signal('user-error', `Not a branch: ${shown(old)}`);
  return refPlan(r, 'git branch -m', [ref, 'refs/heads/' + name], `Branch ${shown(old)} changed since it was read; not renamed`, async child => {
    const x = await child(['branch', '-m', '--end-of-options', old, name], WRITE);
    if (ended(x)) return x;
    if (x.code !== 0) return gitFailed(x, 'Not renamed');
    return { kind: 'done', text: `Branch ${shown(old)} renamed to ${shown(name)}` };
  });
} };
/* How a child that may have written ended without finishing. */
const cut = (x: EdProcResult) => x.error ? shown(x.error) : x.timedOut ? 'Timed out' : x.signal ? `Killed by ${x.signal}` : 'Output cut';
/* b x: a local branch deleted, by update-ref -d with the commit the picker listed it at (a branch moved since is
   not deleted), then its settings (git config's branch.NAME section, as git branch -d removes them), unless a
   branch of that name is back by then. One in use in any worktree (checked out, rebased, bisected) is refused, as
   git branch -d refuses it. One not merged into its upstream, or into HEAD when it has none (git's rule), is
   deleted only after the question, which says how many of its commits are on neither. The count, the question
   and the delete go by one read of the tip, the upstream and the commits both are at, which the witness reads
   again before each child: anything changed in it is stale. */
const branchDeleteKind: VcWriteOp = { backend: 'git', operands: ['ref'], async prepare(r, [t], options) {
  takes(options, '', 'git-branch-delete');
  const ref = refUnder(t, 'refs/heads/'), name = ref.slice(11);
  if (!t.oid || !OID.test(t.oid)) return signal('user-error', `Not a branch: ${shown(name)}`) as never;
  /* the tip, HEAD, the upstream (its tracking ref) and the commit it is at; the reference is the upstream when it
     resolves, else HEAD */
  const look = async () => {
    const x = await Vc.run(r, ['for-each-ref', '--format=%(refname)%00%(upstream)', ref], { ...READ, lossy: true });
    if (x.code !== 0 || badRead(x)) failed(x, 'git for-each-ref');
    const up = x.out.split('\n').map(l => l.split('\0')).find(([n]) => n === ref)?.[1] || null;
    const [state, upAt] = await Promise.all([refState(r, [ref]), up ? resolve(r, up) : null]);
    return { key: JSON.stringify([state.key, up, upAt]), tip: state.at[0], reference: upAt ? up! : 'HEAD', base: upAt ?? state.head };
  };
  const s = await look();
  if (!s.tip) return signal('user-error', `Not a branch: ${shown(name)}`) as never;
  if (s.tip !== t.oid) isStale(`Branch ${shown(name)} changed since it was listed; nothing deleted`);
  const use = await branchInUse(r, ref);
  if (use) signal('user-error', `Not deleted: ${shown(name)} is ${use}`);
  const x = await Vc.run(r, ['rev-list', '--count', s.tip, ...s.base ? ['^' + s.base] : []], READ);
  const n = +x.out.trim();
  if (x.code !== 0 || badRead(x) || !/^\d+$/.test(x.out.trim())) failed(x, 'git rev-list');
  const tip = s.tip, changed = `Branch ${shown(name)} changed while asking; nothing deleted`;
  /* After the delete, its settings go whatever the witness would read: the branch is gone. */
  let deleted = false;
  return { class: n ? 'destructive' : 'plain', name: n ? 'git branch -D' : 'git branch -d', refresh: () => refreshViews(r),
    question: n ? `Branch ${whole(name)} is not fully merged (${n} commit${n === 1 ? '' : 's'} not on ${whole(shortRef(s.reference))}): delete it anyway?` : undefined,
    async witness() {
      if (deleted) return true;
      /* the worktrees first: what the count was of is the last read before the child */
      const use = await branchInUse(r, ref);
      if (use) isStale(`Branch ${shown(name)} is ${use} now; nothing deleted`);
      const now = await look();
      if (now.tip !== tip) isStale(changed);
      if (now.key !== s.key) isStale(`Branch ${shown(name)}'s upstream or HEAD changed while asking; nothing deleted`);
      return true;
    },
    async run(child) {
      const x = await child(['update-ref', '--no-deref', '-d', ref, tip], WRITE);
      if (ended(x)) return x;
      if (x.code !== 0) return await resolve(r, ref, false) !== tip ? { kind: 'stale', text: changed } : gitFailed(x, 'Not deleted');
      deleted = true;
      const said = `Deleted branch ${shown(name)} (was ${tip.slice(0, 7)})`;
      /* a branch of that name created again meanwhile has its settings left to it */
      let back = false, c: EdProcResult;
      try {
        c = await child(['config', '--local', '--no-includes', '--remove-section', '--', 'branch.' + name], { ...WRITE,
          beforeWrite: async () => { if (await resolve(r, ref, false) !== null) { back = true; signal('user-error', 'created again'); } } });
      } catch (e) {
        if (back) return { kind: 'done', text: `${said}; it was created again meanwhile, so the settings under its name were left` };
        return { kind: 'failed', text: `${said}, but its settings were not removed: ${shown(Ed.errorText(e))}` };
      }
      if (ended(c)) return { kind: 'unknown', text: `${said}; whether its settings were removed is not known: ${cut(c)} (see *vc-process*)` };
      if (c.code !== 0 && !/no such section/.test(c.err)) return { kind: 'failed', text: `${said}, but its settings were not removed: ${reason(c)} (see *vc-process*)` };
      return { kind: 'done', text: said + '.' };
    } };
} };
/* t t: a lightweight tag at a commit; never signed, whatever tag.gpgSign says (a signed tag is annotated, and its
   message would need an editor). */
const tagCreateKind: VcWriteOp = { backend: 'git', operands: ['commit'], async prepare(r, [t], options) {
  const [given] = takes(options, 's', 'git-tag-create') as [string];
  const name = await newName(r, 'tag', given), oid = await startOf(r, t, 'commit');
  return refPlan(r, 'git tag', ['refs/tags/' + name], `Tag ${shown(name)} changed since it was read; no tag created`, async child => {
    const x = await child(['tag', '--no-sign', '--end-of-options', name, oid], WRITE);
    if (ended(x)) return x;
    if (x.code !== 0) return gitFailed(x, 'No tag created');
    return { kind: 'done', text: `Tag ${shown(name)} at ${await described(r, oid)}` };
  });
} };
/* t x: a tag deleted, after the question (a tag has no reflog to bring it back from), by update-ref -d with the
   object it was at: a tag moved since is not deleted. */
const tagDeleteKind: VcWriteOp = { backend: 'git', operands: ['ref'], async prepare(r, [t], options) {
  takes(options, '', 'git-tag-delete');
  const ref = refUnder(t, 'refs/tags/'), name = ref.slice(10), oid = await resolve(r, ref, false);
  const changed = `Tag ${shown(name)} changed while asking; nothing deleted`;
  if (!oid) return signal('user-error', `Not a tag: ${shown(name)}`) as never;
  return refPlan(r, 'git tag -d', [ref], changed, async child => {
    const x = await child(['update-ref', '--no-deref', '-d', ref, oid], WRITE);
    if (ended(x)) return x;
    if (x.code !== 0) return await resolve(r, ref, false) !== oid ? { kind: 'stale', text: changed } : gitFailed(x, 'Not deleted');
    return { kind: 'done', text: `Deleted tag '${shown(name)}' (was ${oid.slice(0, 7)})` };
  }, `Delete tag ${whole(name)}?`);
} };
/* z z and z i: the local changes (with STAGED, the staged ones alone) stashed, under the message typed (git's when
   none is), given as one --message= argument. Untracked files are not stashed. Nothing is stashed while a conflict
   is left. */
const stashPushKind: VcWriteOp = { backend: 'git', operands: [], async prepare(r, _t, options) {
  const [msg, staged] = takes(options, 'sb', 'git-stash-push') as [string, boolean];
  await unmerged(r, 'Nothing stashed');
  const args = ['stash', 'push', ...staged ? ['--staged'] : [], ...msg ? ['--message=' + msg] : [], '--'];
  return { class: 'plain', name: 'git stash', refresh: () => refreshViews(r),
    witness: async () => (await conflicted(r)).length === 0 || isStale('A conflict was left since the plan; nothing stashed'),
    async run(child) {
      const x = await child(args, WRITE);
      if (ended(x)) return x;
      /* z i with nothing staged: git says so (on its output or its error, by version), and fails */
      if (x.code !== 0 && /^No staged changes$/m.test(x.out + '\n' + x.err)) return { kind: 'done', text: 'No staged changes' };
      if (x.code !== 0) return gitFailed(x, 'Nothing stashed');
      return { kind: 'done', text: firstLine(x.out) || 'Stashed' };
    } };
} };
const STASH_NAME = /^stash@\{\d+\}$/;
/* The stash target T names, as the stashes are now: refused unless it is the same commit at the same place. */
async function stashOf(r: VcRepo, t: VcWriteOperand): Promise<GitStash> {
  const s = t.kind === 'stash' && t.name && STASH_NAME.test(t.name) ? (await readStashes(r)).find(x => x.name === t.name && x.oid === t.value) : undefined;
  return s ?? isStale(`The stashes changed since ${shown(t.name ?? t.label)} was shown: g r reads them again`);
}
/* A stash's place, checked against its commit: pop and drop need a reflog selector, not a commit. */
const stashThere = async (r: VcRepo, s: GitStash) =>
  await resolve(r, 'refs/' + s.name) === s.oid || isStale(`The stashes changed since ${s.name} was shown: g r reads them again`);
/* QUESTION for stash S, refused when too long to ask whole, saying the git command (VERB) that does it instead. */
function stashQuestion(s: GitStash, question: string, verb: 'drop' | 'pop', done: string): string {
  if (question.length > QUESTION_LENGTH)
    signal('user-error', `${s.name} is not ${done} here: its subject is too long to ask about whole; git stash ${verb} ${s.name} ${verb}s it`);
  return question;
}
/* Stash S dropped by its place, then checked by git's own line (`Dropped refs/stash@{N} (OID)`) to be S's commit: a
   stash pushed by another program as the drop starts shifts the places, and git drops another. That one is then
   stored again, as the newest stash with its commit's subject as message (git stash store has no place to put it
   back at), unless the stash list has it again already; RESTORING told first so that the witness, which would
   find the places changed, lets the store run. Gives git's result when it dropped S or failed, else what
   happened. */
async function dropStash(r: VcRepo, s: GitStash, child: VcWriteChild, restoring: () => void): Promise<EdProcResult | VcWriteOutcome> {
  const x = await child(['stash', 'drop', 'refs/' + s.name], WRITE);
  if (ended(x) || x.code !== 0) return x;
  const gone = /^Dropped refs\/stash@\{\d+\} \(([0-9a-f]+)\)$/m.exec(x.out)?.[1];
  if (gone === s.oid) return x;
  if (!gone || !OID.test(gone)) return { kind: 'unknown', text: 'git did not say which stash it dropped (see *vc-process*): g r reads the stashes again' };
  restoring();
  const y = await Vc.run(r, ['log', '--max-count=1', '--format=%s', gone, '--'], { ...READ, lossy: true });
  const subject = y.code === 0 && !badRead(y) ? y.out.replace(/\n$/, '') : '';
  /* with one stash pushed, git dropped the pushed one (at place 0) or the one above S, never S */
  const dropped = `the stashes moved as the drop started (another program pushed one), and git dropped another (${gone.slice(0, 7)} ${shown(subject)})`;
  const by = `git stash store -m '${subject.replace(/'/g, `'\\''`)}' ${gone} puts it back`;
  const kept = `the one asked about (${s.oid.slice(0, 7)}) is kept: g r shows where`;
  /* another program may have put it back already: no second entry of it */
  const listed = await Vc.run(r, ['log', '--walk-reflogs', '--format=%H', 'refs/stash', '--'], { ...READ, lossy: true });
  if (listed.code !== 0 || badRead(listed)) {
    if (await resolve(r, 'refs/stash', false) !== null)
      return { kind: 'failed', text: `${dropped}; it was not put back, the stash list being unreadable: ${reason(listed)}; ${shown(by)}` };
  } else if (listed.out.split('\n').includes(gone)) return { kind: 'failed', text: `${dropped}; it is in the stash list again already, so it was not stored again, and ${kept}` };
  let z: EdProcResult;
  try { z = await child(['stash', 'store', '-m', subject || 'Stash dropped by mistake', gone], WRITE); }
  catch (e) { return { kind: 'failed', text: `${dropped}; it was not put back: ${shown(Ed.errorText(e))}; ${shown(by)}` }; }
  if (ended(z)) return { kind: 'unknown', text: `${dropped}; whether it was put back is not known: ${cut(z)}; git stash list shows the stashes, ${shown(by)}` };
  if (z.code !== 0) return { kind: 'failed', text: `${dropped}; it was not put back: ${reason(z)}; ${shown(by)}` };
  return { kind: 'failed', text: `${dropped}; it is stored again, as the newest stash (stash@{0}) with its commit's subject as message, and ${kept}` };
}
/* z a and z p: a stash applied by its commit, with its staged changes staged again; when those do not apply to the
   index (git says so and changes nothing), applied again without, its changes then unstaged. A conflict stops it,
   said with its files, the stash kept. Nothing is applied while a conflict is left, nor, when the stash carries
   staged changes, while anything is staged: git's --index then fails for any staged file, one the stash does not
   touch too, and unstages them all (`Index was not unstashed`). A pop asks first (it drops the stash), then, once
   applied, drops it by its place, checked against its commit right before. */
const stashApplyKind: VcWriteOp = { backend: 'git', operands: ['stash'], async prepare(r, [t], options) {
  const [pop] = takes(options, 'b', 'git-stash-apply') as [boolean];
  const s = await stashOf(r, t), done = pop ? 'popped' : 'applied';
  await unmerged(r, `${s.name} not ${done}`);
  const staged = await stagedFiles(r), them = staged.length === 1 ? 'it' : 'them';
  if (staged.length && await stashHasIndex(r, s)) signal('user-error', `${s.name} not ${done}: ${listed(staged)} ${staged.length === 1 ? 'is' : 'are'} staged, and git would unstage ${them}; commit, unstage (u) or stash (z z) ${them} first`);
  const index = JSON.stringify(staged);
  let applied = false, restoring = false;
  return { class: pop ? 'destructive' : 'plain', question: pop ? stashQuestion(s, `Pop ${s.name} ${whole(s.subject)} (applied, then dropped)?`, 'pop', 'popped') : undefined,
    name: pop ? 'git stash pop' : 'git stash apply', refresh: () => refreshViews(r),
    async witness() {
      if (restoring) return true;
      await stashThere(r, s);
      if (!applied && ((await conflicted(r)).length || JSON.stringify(await stagedFiles(r)) !== index))
        isStale(`The index changed since the plan; ${s.name} not ${done}`);
      return true;
    },
    async run(child) {
      let x = await child(['stash', 'apply', '--index', s.oid], WRITE), unindexed = false;
      if (!ended(x) && x.code !== 0 && /conflicts in index\. Try without --index/i.test(x.err)) {
        unindexed = true; x = await child(['stash', 'apply', s.oid], WRITE);
      }
      if (ended(x)) return x;
      if (x.code !== 0 && /^CONFLICT /m.test(x.out + '\n' + x.err)) {
        const files = await conflicted(r);
        return { kind: 'stopped', text: `${s.name} applied with conflicts${files.length ? ' in ' + listed(files) : ''}: resolve them and stage them (s); the stash is kept${pop ? ' (z k drops it)' : ''}` };
      }
      if (x.code !== 0 && /^Index was not unstashed\./m.test(x.err)) return { kind: 'failed', text: `${s.name} not ${done}: ${inTheWay(x) || reason(x)}; git unstaged the staged changes (see *vc-process*)` };
      if (x.code !== 0) return gitFailed(x, `${s.name} not ${done}`);
      const also = unindexed ? '; its staged changes are unstaged: they did not apply to the index' : '';
      if (!pop) return { kind: 'done', text: `${s.name} applied${also}` };
      applied = true;
      const kept = (why: string): VcWriteOutcome => ({ kind: 'failed', text: `${s.name} applied${also}, but not dropped: ${why}; z k drops it` });
      let d: EdProcResult | VcWriteOutcome;
      try { d = await dropStash(r, s, child, () => { restoring = true; }); } catch (e) { return kept(shown(Ed.errorText(e))); }
      if (!('code' in d)) return d.kind === 'failed' ? kept(d.text) : { kind: d.kind, text: `${s.name} applied${also}; ${d.text}` };
      if (ended(d)) return { kind: 'unknown', text: `${s.name} applied${also}; whether it was dropped is not known: g r reads the stashes again` };
      if (d.code !== 0) return kept(`${reason(d)} (see *vc-process*)`);
      return { kind: 'done', text: `${s.name} popped${also}` };
    } };
} };
/* z k: a stash dropped, after the question naming it, by its place, checked against its commit right before. */
const stashDropKind: VcWriteOp = { backend: 'git', operands: ['stash'], async prepare(r, [t], options) {
  takes(options, '', 'git-stash-drop');
  const s = await stashOf(r, t);
  let restoring = false;
  return { class: 'destructive', question: stashQuestion(s, `Drop ${s.name} ${whole(s.subject)}?`, 'drop', 'dropped'), name: 'git stash drop', refresh: () => refreshViews(r),
    witness: async () => restoring || stashThere(r, s),
    async run(child) {
      const x = await dropStash(r, s, child, () => { restoring = true; });
      if (!('code' in x)) return x.kind === 'failed' ? { kind: 'failed', text: `${s.name} not dropped: ${x.text}` } : { kind: x.kind, text: `${s.name}: ${x.text}` };
      if (ended(x)) return x;
      if (x.code !== 0) return gitFailed(x, `${s.name} not dropped`);
      return { kind: 'done', text: firstLine(x.out).replace(/^Dropped refs\/stash@/, 'Dropped stash@') || `Dropped ${s.name}` };
    } };
} };
/* A status check (checkPreimages, statusPlaces) that finds the files changed: stale, not refused. */
async function staleAs<T>(f: () => Promise<T> | T): Promise<T> {
  try { return await f(); }
  catch (e) { if (e instanceof L.SchemeError && e.kind === 'user-error' && Ed.errorText(e) === STALE_STATUS) isStale(STALE_STATUS); throw e; }
}
/* OID as a question names it: its short hash and its subject, whole. */
async function questioned(r: VcRepo, oid: string): Promise<string> {
  const [c] = await readLog(r, ['--max-count=1', oid]);
  return c ? `${c.hash} ${whole(c.subject)}` : oid.slice(0, 7);
}
/* FILES as a question names them, each whole and once, sorted (pathLabel escapes a name's `,` and `>`) */
const fileList = (files: Pick<GitFile, 'path' | 'orig'>[]) => [...new Set(files.map(f => pathPair(f.path, f.orig)))].sort().join(', ');
const one = (names: string[], s: string, p: string) => `${listed(names)} ${names.length === 1 ? s : p}`;
/* A ref name as git holds it (a code unit a byte) as strict UTF-8 text, else null */
const refText = (raw: string) => { const text = gitPath(raw); return text.isWellFormed() ? text : null; };
/* The files marked assume-unchanged (lower case in ls-files -v), whose changes status hides */
async function assumed(r: VcRepo): Promise<string[]> {
  const x = await Vc.run(r, ['ls-files', '-v', '-z'], { ...READ, rawStdout: true, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git ls-files');
  return x.out.split('\0').filter(e => /^[a-z] /.test(e)).map(e => gitPath(e.slice(2)));
}
/* An unstaged git add -N entry, or a rename shown because of one: the index holds none of its content */
const intentToAdd = (f: GitFile) => f.label === X_LABEL.A || f.orig !== null;

/* O s, O m and O h: HEAD (the branch it names, or a detached HEAD) reset to a commit. What a reset discards is read
   once, by the plan: HEAD and the commit it is at, a merge, cherry-pick or revert in progress (refused: m a, A a or
   _ a abort it; a rebase or git am may be reset in), conflicts (refused for soft, as git does), and, for a mixed or
   hard reset, the index's revision and its staged and conflicted files, for a hard one its unstaged files too, the
   assume-unchanged ones (refused) and the untracked files it would overwrite, each file's entry on disk. The
   question names them all, whole; the witness reads them again, and the commit, right before git runs. A soft reset
   is update-ref's compare-and-swap from the commit read; after a mixed or hard reset ORIG_HEAD is checked against
   it, and after one that failed what it changed is read again. */
type ResetMode = 'soft' | 'mixed' | 'hard';
const Mode = (mode: ResetMode) => mode[0].toUpperCase() + mode.slice(1);
async function resetRead(r: VcRepo, mode: ResetMode, oid: string) {
  /* the index pinned before status reads it, as the status view reads it */
  const indexFile = mode === 'soft' ? null : await Ed.worktreeIndexFileRevision(r);
  const state = await gitStatePaths(r, mode !== 'soft');
  const shared = state.length === seqNames.length + 2 ? state.pop()! : '';
  const index = mode === 'soft' ? null : await Ed.worktreeIndexRevision(r, { path: shared, before: indexFile });
  const [m, seq, damage, hidden] = await Promise.all([readStatus(r), readSeq(r, false, state, true),
    mode === 'hard' ? overwritten(r, oid) : null, mode === 'hard' ? assumed(r) : []]);
  const staged = [...m.unmerged, ...m.staged], unstaged = new Set(m.unstaged.map(f => f.path));
  const dirty = mode === 'hard' ? [...staged, ...m.unstaged.filter(f => !f.gitlink)] : staged;
  const op = seq?.op ?? null, records = (fs: GitFile[]) => fs.map(f => [f.path, f.orig, f.record]);
  return { ref: m.ref === null ? null : refText(m.ref), rawRef: m.ref, oid: m.oid, op, index, unmerged: m.unmerged, staged, dirty,
    stagedOnly: mode === 'mixed' ? m.staged.filter(f => unstaged.has(f.path)) : [],
    intent: mode === 'mixed' ? m.unstaged.filter(intentToAdd) : [], hidden, lost: damage?.lost ?? [], files: damage?.files ?? [],
    key: JSON.stringify([m.ref, m.oid, op, index, records(staged), mode === 'soft' ? [] : records(m.unstaged), hidden, damage]) };
}
const ABORTS: Partial<Record<GitSeqOp, string>> = { merge: 'm a', 'cherry-pick': 'A a', revert: '_ a' };
const resetKind: VcWriteOp = { backend: 'git', operands: ['commit'], async prepare(r, [t], options) {
  const mode = options.length === 1 && options[0] instanceof L.Sym && ['soft', 'mixed', 'hard'].includes(options[0].name)
    ? options[0].name as ResetMode : signal('user-error', 'git-reset: not the options it takes') as never;
  const oid = OID.test(t.value) && await resolve(r, t.value) === t.value ? t.value : signal('user-error', `Not a commit: ${shown(t.label)}`) as never;
  const before = await resetRead(r, mode, oid);
  if (before.rawRef !== null && before.ref === null)
    signal('user-error', `Not reset: the name of the branch HEAD is on is not UTF-8; git reset --${mode} ${oid} in a terminal resets`);
  if (before.op) signal('user-error', `Not reset: a ${before.op} is in progress; ${ABORTS[before.op]} aborts it`);
  if (mode === 'soft' && before.unmerged.length) {
    const names = before.unmerged.map(f => f.path), it = names.length === 1 ? 'it' : 'them';
    signal('user-error', `Not reset: a soft reset keeps the index, and ${one(names, 'is', 'are')} in conflict there; resolve and stage ${it} (s), or reset with O m or O h`);
  }
  if (mode !== 'soft' && !before.index) signal('user-error', 'Not reset: Git\'s index cannot be verified; nothing done');
  if (before.hidden.length)
    signal('user-error', `Not reset: ${one(before.hidden, 'is', 'are')} marked assume-unchanged, so git status does not show changes to ${before.hidden.length === 1 ? 'it' : 'them'}; git reset --hard ${oid} in a terminal resets`);
  /* each file a hard reset discards or overwrites, by its entry on disk; one that cannot be identified (a name that
     is not UTF-8, a repository of its own git does not look into) is refused, never asked about */
  const paths = new Set(mode === 'hard' ? [...filePaths(before.dirty), ...before.files.map(gitPath)] : []), places: GitModel['places'] = new Map();
  await statusPlaces(r, paths, places);
  const unknown = [...paths].filter(p => p.endsWith('/') || !places.get(p));
  if (unknown.length) signal('user-error', `Not reset: ${listed(unknown)} cannot be verified (a name that is not UTF-8, or a repository of its own); git reset --hard ${oid} in a terminal resets`);
  const head = before.ref === null ? 'HEAD' : shortRef(before.ref), what = await described(r, oid);
  let question: string | undefined;
  if (mode !== 'soft') {
    const at = `${Mode(mode)} reset ${whole(head)} to ${await questioned(r, oid)}`, clauses: string[] = [];
    if (mode === 'mixed') {
      if (before.staged.length) clauses.push(`discarding the staged changes to ${fileList(before.staged)} from the index`);
      if (before.stagedOnly.length) clauses.push(`the staged version of ${fileList(before.stagedOnly)} lost, as the work tree does not have it`);
      if (before.intent.length) clauses.push(`dropping the intent-to-add entr${before.intent.length === 1 ? 'y' : 'ies'} of ${fileList(before.intent.map(f => ({ path: f.path, orig: null })))}`);
      question = `${at}, ${clauses.length ? clauses.join(', ') : 'with nothing staged'} (leaving the work tree as is)?`;
    } else {
      const lost = before.files.map(p => pathLabel(gitPath(p))).sort();
      if (before.dirty.length) clauses.push(`discarding the uncommitted changes to ${fileList(before.dirty)}`);
      if (lost.length) clauses.push(`overwriting ${lost.length === 1 ? 'the untracked file' : lost.length + ' untracked files'} ${lost.join(', ')}`);
      question = `${at}${clauses.length ? ', ' + clauses.join(', and ') : ''}?`;
    }
    if (question.length > QUESTION_LENGTH)
      signal('user-error', `Not reset: naming whole what it would discard makes the question longer than ${QUESTION_LENGTH} characters; git status shows it, and git reset --${mode} ${oid} in a terminal resets`);
  }
  const said = `${shown(head)} reset to ${what} (${mode})`;
  return { class: mode === 'soft' ? 'plain' : 'destructive', question, name: `git reset --${mode}`, refresh: () => refreshViews(r),
    async witness() {
      if (await resolve(r, oid) !== oid) isStale('The commit to reset to is gone; nothing reset');
      const now = await resetRead(r, mode, oid);
      if (now.rawRef !== before.rawRef || now.oid !== before.oid) isStale('HEAD moved since the plan; nothing reset');
      if (now.key !== before.key) isStale('The files or the index the reset affects changed since the plan; nothing reset');
      await staleAs(() => statusPlaces(r, paths, places, true));
      return true;
    },
    async run(child) {
      if (mode === 'soft') {
        /* the branch HEAD names (or a detached HEAD itself) moved from the commit read, else nothing; ORIG_HEAD where
           HEAD was, as git reset sets it */
        const old = before.oid ?? '0'.repeat(oid.length);
        const steps = before.ref === null ? ['option no-deref', `update HEAD ${oid} ${old}`] : [`update ${before.ref} ${oid} ${old}`];
        if (before.oid) steps.push(`update ORIG_HEAD ${before.oid}`);
        const x = await child(['update-ref', '-m', `reset: moving to ${oid}`, '--stdin'], { ...WRITE, input: ['start', ...steps, 'commit', ''].join('\n') });
        if (ended(x)) return x;
        if (x.code !== 0) {
          const [ref, at] = await Promise.all([symbolicHead(r), resolve(r, 'HEAD')]);
          return ref !== before.ref || at !== before.oid ? { kind: 'stale', text: 'HEAD moved as the reset started; nothing reset' } : gitFailed(x, 'Not reset');
        }
        return { kind: 'done', text: said };
      }
      const x = await child(['reset', '-q', '--' + mode, oid, '--'], WRITE);
      if (ended(x)) return x;
      if (x.code !== 0) {
        /* git may have written before it failed: "Not reset" only when all is as read */
        let now: Awaited<ReturnType<typeof resetRead>> | null = null, same = false;
        try {
          now = await resetRead(r, mode, oid);
          same = now.key === before.key;
          if (same) await staleAs(() => statusPlaces(r, paths, places, true));
        } catch (e) {
          if (!now || !(e instanceof L.SchemeError && e.kind === 'vc-write-stale'))
            return { kind: 'unknown', text: `git reset failed: ${reason(x)} (see *vc-process*); whether it changed anything first is not known (${shown(Ed.errorText(e))}): git status shows it` };
          same = false;
        }
        if (same) return gitFailed(x, 'Not reset');
        return { kind: 'failed', text: `${shown(head)} ${now!.oid === before.oid ? 'not moved' : 'moved'}, but git reset changed the index or the work tree before it failed: ${reason(x)} (see *vc-process*); git status shows what it did` };
      }
      const orig = before.oid && await resolve(r, 'ORIG_HEAD', false);
      if (before.oid && orig !== before.oid)
        return { kind: 'unknown', text: `${said}, but HEAD may have moved as git reset started: ORIG_HEAD is at ${orig ? orig.slice(0, 7) : 'nothing'}, not ${before.oid.slice(0, 7)}; git reflog shows where it was` };
      return { kind: 'done', text: said };
    } };
} };

/* x: what a file target of the status view names. The value is the host's own spelling of the row (its part, file,
   hunk and selected lines); the write interface admits it only while the view shows the listing it was issued in,
   so the row is found again in that listing. */
const writeViews = new WeakMap<VcWriteView, EdBuffer>();
const fileValue = (t: GitTarget) => JSON.stringify([t.part, t.file?.path ?? null, t.hunk ?? null, t.lines ?? null]);
function fileTarget(view: VcWriteView, t: VcWriteOperand): { v: GitStatus; t: GitTarget } {
  const b = writeViews.get(view), v = b && viewOf(b);
  if (!v || v.kind !== 'status') return signal('user-error', 'x discards in a Git status view') as never;
  const [part, path, hunk, lines] = JSON.parse(t.value) as [GitPart, string | null, number | null, number[] | null];
  if (!PARTS.includes(part)) return isStale(STALE_STATUS);
  const file = path === null ? null : v.model[part].find(f => f.path === path);
  if (file === undefined) return isStale(STALE_STATUS);
  return { v, t: { part, file, ...hunk === null ? {} : { hunk }, ...lines === null ? {} : { lines } } };
}
/* x: an untracked file or directory deleted (git clean), an unstaged file put back as the index has it (git
   checkout), an unstaged hunk or selected lines put back, or a staged file, hunk or lines taken out of the index
   and the work tree both (git apply --reverse, with --index), or a whole part of the status, each by git's literal
   pathspecs after -- or a patch on its input. A conflict, a submodule, an intent-to-add file and a file a directory
   has replaced are refused. The question names every file whole, the part and the hunk; the witness is the status
   view's own read of them, checked when the plan is made and again right before git runs. One child, read again
   when git stops partway. */
const discardKind: VcWriteOp = { backend: 'git', operands: ['file'], async prepare(r, [target], options, view) {
  takes(options, '', 'git-discard');
  const { v, t } = fileTarget(view, target);
  if (t.part === 'unmerged') signal('user-error', 'A conflict is not discarded here: resolve it, then stage it with s');
  const files = t.file ? [t.file] : v.model[t.part];
  if (!files.length) signal('user-error', 'Nothing to discard here');
  if (files.some(f => f.gitlink)) signal('user-error', 'A submodule is not discarded here: use Git in the submodule');
  if (t.part === 'unstaged' && t.hunk === undefined) {
    const intent = files.filter(intentToAdd).map(f => f.path);
    if (intent.length)
      signal('user-error', `Not discarded: ${one(intent, 'is', 'are')} intent-to-add (git add -N), and the index holds none of ${intent.length === 1 ? 'its' : 'their'} content; git rm --cached -- ${listed(intent)} in a terminal makes ${intent.length === 1 ? 'it' : 'them'} untracked, and x then deletes ${intent.length === 1 ? 'it' : 'them'}`);
  }
  if (t.part !== 'untracked') {
    const dirs = files.filter(f => Ed.host.files?.tree?.entry(join(r.root, f.path))?.kind === 'dir').map(f => f.path);
    if (dirs.length)
      signal('user-error', `Not discarded: ${one(dirs, 'is a directory', 'are directories')} in the work tree, which git would delete with all ${dirs.length === 1 ? 'it holds' : 'they hold'}, ignored files too; move ${dirs.length === 1 ? 'it' : 'them'} away, then x restores ${listed(dirs)}`);
  }
  let args: string[], patch: string | undefined;
  if (t.part === 'untracked') args = ['clean', '-f', '-d', '-q', '--', ...pathspecs(files, false)];
  else if (t.part === 'unstaged' && t.hunk === undefined) args = ['checkout', '-q', '--no-recurse-submodules', '--', ...pathspecs(files, false)];
  else {
    patch = patchOf(v, t, files, true) ?? signal('user-error', 'No change selected') as never;
    args = t.part === 'staged' ? applyArgs('--reverse', '--index') : applyArgs('--reverse');
  }
  const check = await staleAs(() => checkPreimages(v, t.part, files));
  await staleAs(() => check(r));
  const leaves = t.part === 'untracked' ? [...new Set(untrackedUnder(v.model, files))].sort() : [];
  const count = (n: number) => n > 1 ? `${n} files: ` : '';
  const changes = `the ${t.part} changes to ${count(files.length)}${fileList(files)}`;
  let what = t.part === 'untracked' ? `untracked ${count(leaves.length)}${leaves.map(pathLabel).join(', ')}` : changes;
  if (t.hunk !== undefined) {
    const h = t.file!.diff!.hunks[t.hunk], at = (s: number, n: number) => n === 1 ? `${s}` : `${s},${n}`;
    const hunk = `hunk @@ -${at(h.oldStart, h.oldLines)} +${at(h.newStart, h.newLines)} @@`;
    if (!t.lines) what = `${hunk} of ${changes}`;
    else {
      const ls = [...t.lines].sort((a, b) => a - b), lo = ls[0] + 1, hi = ls[ls.length - 1] + 1;
      what = `${ls.length} selected line${ls.length === 1 ? '' : 's'} (${lo === hi ? `diff line ${lo}` : `diff lines ${lo}–${hi}`} of ${hunk}) of ${changes}`;
    }
  }
  const question = `${t.part === 'untracked' ? 'Delete' : 'Discard'} ${what}?`;
  if (question.length > QUESTION_LENGTH) {
    const single = files.length === 1, dir = single && leaves.length > 1 ? pathLabel(files[0].path) : '';
    signal('user-error', `Not discarded: naming ${dir ? 'every file in ' + dir : single ? 'the file' : 'every file'} whole makes the question longer than ${QUESTION_LENGTH} characters; ${dir ? `git clean -f -d -- ${dir} in a terminal deletes it` : single ? 'use git in a terminal' : 'x on each file discards them one at a time'}`);
  }
  const said = `${t.part === 'untracked' ? 'Deleted' : 'Discarded'} ${what}`;
  const onDisk = (p: string) => !!Ed.host.files?.tree?.entry(join(r.root, p.replace(/\/$/, '')));
  return { class: 'destructive', question, name: `git ${args[0]}`, refresh: () => refreshViews(r),
    witness: async () => { await staleAs(() => check(r)); return true; },
    async run(child) {
      const x = await child(args, { ...WRITE, input: patch });
      if (!ended(x) && x.code === 0) {
        const left = t.part === 'untracked' ? files.filter(f => f.path.endsWith('/') && onDisk(f.path)).map(f => f.path) : [];
        return { kind: 'done', text: said + (left.length ? `; ${one(left, 'is', 'are')} left, holding files git ignores` : '') };
      }
      /* git clean says why it left a file as a warning */
      const warned = /^warning: (.*)$/m.exec(x.err)?.[1], why = ended(x) ? `${cut(x)}; the discard may have happened in part`
        : `${inTheWay(x) ?? (reason(x) === `exit ${x.code}` && warned ? shown(warned).slice(0, 300) : reason(x))} (see *vc-process*)`;
      const kind = ended(x) ? 'unknown' : 'failed';
      /* which files git discarded: gone from the disk, or from the part (written on disk: not known) */
      let gone: string[], left: string[], touched: string[] = [];
      try {
        if (t.part === 'untracked') { gone = leaves.filter(p => !onDisk(p)); left = leaves.filter(p => !gone.includes(p)); }
        else {
          const now = await readStatus(r, pathspecs(files, true)), still = new Set(now[t.part].map(f => f.path));
          gone = files.filter(f => !still.has(f.path)).map(f => f.path); left = files.map(f => f.path).filter(p => !gone.includes(p));
          touched = [...filePaths(files.filter(f => still.has(f.path)))].filter(p => statusPlace(r, p)?.key !== v.model.places.get(p)?.key);
        }
      } catch (e) { return { kind: 'unknown', text: `Not all discarded: ${why}; which were is not known (${shown(Ed.errorText(e))}): g r reads the status again` }; }
      if (touched.length)
        return { kind: 'unknown', text: `${gone.length ? `Discarded ${listed(gone)}, but not all: ` : 'Not all discarded: '}${why}; git wrote ${listed(touched)} as it failed: g r reads the status again` };
      const none = leaves.length > 1 || files.length > 1 ? 'Nothing discarded' : 'Not discarded';
      return { kind, text: gone.length ? `${t.part === 'untracked' ? 'Deleted' : 'Discarded'} ${listed(gone)}, but not ${listed(left)}: ${why}` : `${none}: ${why}` };
    } };
} };
Object.assign(Ed.vcWriteOps ??= Object.create(null), {
  'git-checkout': checkoutKind, 'git-branch-create': branchCreateKind, 'git-branch-rename': branchRenameKind, 'git-branch-delete': branchDeleteKind,
  'git-tag-create': tagCreateKind, 'git-tag-delete': tagDeleteKind, 'git-stash-push': stashPushKind, 'git-stash-apply': stashApplyKind, 'git-stash-drop': stashDropKind,
  'git-reset': resetKind, 'git-discard': discardKind, 'git-commit': commitKind, 'git-commit-fixup': fixupKind,
});

/* The Git repository each view was last read in by %git-ref-read, for %git-refresh-views after it is killed. */
const planned = new WeakMap<EdBuffer, VcRepo>();
/* VIEW's issuer, refused before anything is asked: a jj view, under the image's replay, while another write (a fetch,
   a push) runs in its repository. */
function refView(b: SchemeValue) {
  const issuer = Ed.vcWriteIssuer(b), r = issuer.view.repo;
  if (r.vcs !== 'git') signal('user-error', JJ_HISTORY);
  planned.set(b as EdBuffer, r);
  const refusal = Ed.proc.refusal(), running = Vc.busy.get(r.root);
  if (refusal) signal('user-error', refusal);
  if (running) signal('user-error', `${running} still runs in this repository; nothing done`);
  return issuer;
}
L.D<SchemeProcedure>('%git-ref-check', 'VIEW', 'Refuse what %git-ref-read would refuse before it asks anything, without waiting: VIEW not the selected Git view, the image replaying, another write running in its repository.',
  args => { if (args.length !== 1) return signal('wrong-number-of-arguments', '%git-ref-check', args.length); refView(args[0]); return true; });
Ed.blockingEditorPrimitive('%git-ref-read', 'VIEW WHICH',
  'In VIEW, the selected Git status or log view, read in the minibuffer what the write WHICH (checkout, branch-create, branch-new, branch-rename, branch-delete, tag-create, tag-delete, stash, stash-index, stash-apply, stash-pop, stash-drop, reset-soft, reset-mixed, reset-hard, fixup, merge, cherry-pick, revert, rebase, fetch, fetch-all, pull, push or push-force) acts on, with the host\'s prompts, defaults (the row at point) and completion: a list of its targets and its options, for vc-write-prepare, which checks them again; for merge, cherry-pick, revert, rebase and the remote commands a list of the kind that runs (the start, or git-sequence-step going on with the same operation in progress), its targets and its options, the commits of a Visual selection taken for a cherry-pick or a revert unasked. Refused while another write (a fetch, a push) runs in the repository, before any prompt.',
  async args => {
    if (args.length !== 2) return signal('wrong-number-of-arguments', '%git-ref-read', args.length);
    const which = args[1] instanceof L.Sym ? args[1].name : '', { view: v, issue: issued } = refView(args[0]), r = v.repo;
    /* each target bound to WHICH: a write of another kind refuses it */
    const issue = (kind: VcWriteKind, row: VcWriteIssued) => issued(kind, { ...row, read: which });
    /* The repository stays the view's while asking, though the view publishes a newer listing meanwhile; the
       targets then refuse. */
    const release = Ed.holdWorktreeRepo(r);
    try { return await read(); } finally { release?.(); }
    async function read() {
    const point = v.rows('commit', false)[0]?.value;
    const ref = (name: string, oid?: string) => issue('ref', { value: name, label: shortRef(name), oid });
    const commit = (oid: string) => issue('commit', { value: oid, label: oid.slice(0, 7) });
    /* a ref offered (or a short name of one alone), else the commit a revision typed names */
    const revision = async (refs: GitRefs, rev: string, none: string, what: string) => {
      if (!rev) signal('user-error', none);
      const named = namedRef(refs, rev);
      return named ? ref(named) : commit((await resolve(r, rev)) || signal('user-error', `Not a ${what}: ${shown(rev)}`) as never);
    };
    const name = async (prompt: string, kind: 'branch' | 'tag') =>
      newName(r, kind, (await Ed.readMini(prompt, '', null, { kind: `git-${kind}-name` })).trim());
    const stash = async (verb: string) => {
      const row = v.rows('stash', false)[0];
      if (row) return issue('stash', row);
      if (!await resolve(r, 'refs/stash')) signal('user-error', 'No stashes');
      const stashes = (await readStashes(r)).filter(s => STASH_NAME.test(s.name));
      const pick = await ask(`${verb} stash`, stashes.map(s => s.name), stashes[0]?.name, true);
      const s = stashes.find(x => x.name === pick) || signal('user-error', `Not a stash: ${shown(pick)}`) as never;
      return issue('stash', { value: s.oid, name: s.name, label: s.name });
    };
    switch (which) {
      case 'checkout': {
        const [refs, current] = await Promise.all([readRefs(r), currentBranch(r)]);
        const at = await revAt(r, { commit: point }, refs, current);
        const rev = await ask('Checkout', refNames(refs), at && refs.heads.has(at) ? 'refs/heads/' + at : at);
        return L.list(L.list(await revision(refs, rev, 'No branch or commit given', 'branch or commit')), L.NIL);
      }
      case 'branch-create': case 'branch-new': {
        const swap = which === 'branch-create', [refs, current] = await Promise.all([readRefs(r), currentBranch(r)]);
        const base = await revAt(r, { commit: point }, refs, current) ?? current ?? 'HEAD';
        const start = await ask(swap ? 'Create and checkout branch starting at' : 'Create branch starting at', refNames(refs), refs.heads.has(base) ? 'refs/heads/' + base : base);
        const t = await revision(refs, start, 'No revision given', 'commit');
        return L.list(L.list(t), L.list(await name('Name for new branch: ', 'branch'), swap));
      }
      case 'branch-rename': {
        const [refs, current] = await Promise.all([readRefs(r), currentBranch(r)]);
        const old = await ask('Rename branch', [...refs.heads.keys()], current !== null && refs.heads.has(current) ? current : undefined, true);
        if (!old || !refs.heads.has(old)) signal('user-error', `Not a branch: ${shown(old)}`);
        return L.list(L.list(ref('refs/heads/' + old)), L.list(await name(`Rename ${shown(old)} to: `, 'branch')));
      }
      case 'branch-delete': {
        const [refs, current] = await Promise.all([readRefs(r), currentBranch(r)]);
        const at = await revAt(r, { commit: point }, refs, current), others = [...refs.heads.keys()].filter(n => n !== current);
        const pick = await ask('Delete branch', others, at !== undefined && at !== current && refs.heads.has(at) ? at : undefined, true);
        if (!pick || !refs.heads.has(pick)) signal('user-error', `Not a branch: ${shown(pick)}`);
        /* with the commit the listing showed it at: the delete is of that commit */
        return L.list(L.list(ref('refs/heads/' + pick, refs.heads.get(pick))), L.NIL);
      }
      case 'tag-create': {
        const refs = await readRefs(r), tag = await name('Tag name: ', 'tag');
        const oid = await commitOf(r, await ask(`Tag ${shown(tag)} at`, refNames(refs), point ?? 'HEAD'));
        return L.list(L.list(commit(oid)), L.list(tag));
      }
      case 'tag-delete': {
        const refs = await readRefs(r), pick = await ask('Delete tag', refs.tags, undefined, true);
        if (!pick || !refs.tags.includes(pick)) signal('user-error', `Not a tag: ${shown(pick)}`);
        return L.list(L.list(ref('refs/tags/' + pick)), L.NIL);
      }
      case 'stash': case 'stash-index': {
        const staged = which === 'stash-index';
        await unmerged(r, 'Nothing stashed');
        const msg = (await Ed.readMini(staged ? 'Stash the staged changes, message: ' : 'Stash message: ', '', null, { kind: 'git-stash-message' })).trim();
        return L.list(L.NIL, L.list(msg, staged));
      }
      case 'stash-apply': case 'stash-pop': {
        const pop = which === 'stash-pop';
        return L.list(L.list(await stash(pop ? 'Pop' : 'Apply')), L.list(pop));
      }
      case 'stash-drop': return L.list(L.list(await stash('Drop')), L.NIL);
      case 'fixup': {
        /* refused before the prompt as the plan would refuse it; the commit on the line at point (one in HEAD's
           history), else one typed, HEAD by default, which the plan asks about */
        await ready(r, 'fixup');
        const row = here(args[0] as EdBuffer).row?.commit;   // not an unpulled commit's line, nor HEAD's or the upstream's
        if (row && OID.test(row)) return L.list(L.list(issue('commit', { value: row, label: row.slice(0, 7), picked: true })), L.NIL);
        const rev = (await Ed.readMini('Fix up commit (HEAD): ', '', null, { kind: 'git-rev' })).trim() || 'HEAD';
        const oid = await resolve(r, rev) || signal('user-error', `Not a commit: ${shown(rev)}`) as never;
        return L.list(L.list(issue('commit', { value: oid, label: oid.slice(0, 7), typed: rev })), L.NIL);
      }
      case 'reset-soft': case 'reset-mixed': case 'reset-hard': {
        const mode = which.slice(6) as ResetMode, [refs, at] = await Promise.all([readRefs(r), symbolicHead(r)]);
        const rev = await ask(`${Mode(mode)} reset ${at === null ? 'HEAD' : shown(shortRef(at))} to`, refNames(refs), point ?? 'HEAD');
        return L.list(L.list(commit(await commitOf(r, rev))), L.list(intern(mode)));
      }
      case 'merge': case 'cherry-pick': case 'revert': case 'rebase': {
        /* a list of the kind that runs, its targets and its options: going on with the same operation in progress,
           else the start, on the commits selected (A A, _ _), else on what is asked for */
        const kind = which as GitSeqKind, S = SEQ[kind], picks = kind === 'cherry-pick' || kind === 'revert';
        const selected = picks ? v.rows('commit', true) : [];
        const st = await seqState(r), op = shownOp(st);
        if (op === kind && kind !== 'rebase') return L.list(intern('git-sequence-step'), L.NIL, L.list(intern(kind), intern('continue')));
        if (op) signal('user-error', inProgress(op));
        await unmerged(r, `No ${S.name} started`);
        const sel = {};
        if (selected.length) return L.list(intern('git-' + kind), L.list(...selected.map(t => issue('commit', { ...t, sel }))), L.NIL);
        const [refs, current] = await Promise.all([readRefs(r), currentBranch(r)]), head = current !== null ? shown(current) : 'HEAD';
        const typed = (rev: string, oid: string) => issue('commit', { value: oid, label: oid.slice(0, 7), typed: rev });
        if (picks) {
          const rev = await ask(`${S.Name} commit or range A..B`, refNames(refs), point);
          const dots = rev.indexOf('..');
          if (dots > 0 && dots + 2 < rev.length && rev[dots + 2] !== '.' && !rev.includes('..', dots + 2)) {
            const value = `${await commitOf(r, rev.slice(0, dots))}..${await commitOf(r, rev.slice(dots + 2))}`;
            return L.list(intern('git-' + kind), L.list(issue('commit', { value, label: rev, typed: rev, range: kind })), L.NIL);
          }
          return L.list(intern('git-' + kind), L.list(typed(rev, await commitOf(r, rev))), L.NIL);
        }
        const at = await revAt(r, { commit: point }, refs, current);
        const rev = await ask(kind === 'merge' ? `Merge into ${head}` : `Rebase ${head} onto`, refNames(refs).filter(n => n !== 'refs/heads/' + current),
          at && at !== current ? refs.heads.has(at) ? 'refs/heads/' + at : at : undefined);
        const named = namedRef(refs, rev);
        const t = named ? ref(named, await resolve(r, named, false) ?? undefined) : typed(rev, await commitOf(r, rev));
        return L.list(intern('git-' + kind), L.list(t), L.NIL);
      }
      /* the remote commands: the kind that runs, its targets (a remote, a remote-tracking branch, read for that
         command alone) and its options */
      case 'fetch': {
        const branch = await currentBranch(r), up = branch === null ? null : await upstreamOf(r, branch);
        const name = up && up.remote !== '.' ? up.remote : await askRemote(r, 'Fetch from remote');
        return L.list(intern('git-fetch'), L.list(issue('remote', { value: name, label: name })), L.NIL);
      }
      case 'fetch-all': return L.list(intern('git-fetch-all'), L.NIL, L.NIL);
      case 'push-force': return L.list(intern('git-push-force'), L.NIL, L.NIL);
      case 'pull': case 'push': {
        const branch = await branchFor(r, which === 'pull' ? 'pull into it' : 'push it'), up = await upstreamOf(r, branch);
        if (up) return L.list(intern('git-' + which), L.NIL, L.NIL);
        if (which === 'push') {
          const name = await askRemote(r, `Set upstream of ${shown(branch)} and push to remote`);
          return L.list(intern('git-push-setup'), L.list(issue('remote', { value: name, label: name })), L.NIL);
        }
        const refs = await readRefs(r), mine = refs.remotes.find(n => n.endsWith('/' + branch));
        if (!refs.remotes.length) signal('user-error', `${shown(branch)} has no upstream, and there is no remote branch to pull from: f u fetches them`);
        const name = await ask(`Set upstream of ${shown(branch)} and pull from`, refs.remotes, mine, true);
        if (!refs.remotes.includes(name)) signal('user-error', `Not a remote branch: ${shown(name)}`);
        return L.list(intern('git-pull-setup'), L.list(ref('refs/remotes/' + name, await resolve(r, 'refs/remotes/' + name, false) ?? undefined)), L.NIL);
      }
      default: return signal('user-error', 'WHICH is checkout, branch-create, branch-new, branch-rename, branch-delete, tag-create, tag-delete, stash, stash-index, stash-apply, stash-pop, stash-drop, reset-soft, reset-mixed, reset-hard, fixup, merge, cherry-pick, revert, rebase, fetch, fetch-all, pull, push or push-force') as never;
    }
    }
  });
Ed.blockingEditorPrimitive('%git-refresh-views', 'VIEW',
  'Read again every Git status and log view of the repository %git-ref-read last read VIEW in, even if VIEW was killed since; #f when it never read VIEW.',
  async ([b]) => {
    const r = b instanceof Ed.Buffer ? planned.get(b) : undefined;
    if (!r) return false;
    await refreshViews(r);
    return true;
  });

/* ---------- fetch, pull and push: kinds of the write interface ----------
   f u, f a, F u, p u and p f are Scheme (scm/worktree-git.scm). %git-ref-read reads what each acts on: f u's remote
   (the upstream's, else one asked for), F u's remote-tracking branch and p u's remote when the branch has no
   upstream yet (git-pull-setup, git-push-setup), and says which kind runs. Scheme passes only those targets: the
   remote, the refs, the refspecs and the URL are the host's, read from git's configuration, pinned in the plan and
   read again right before git runs. Fetch, pull and a plain push are outward: unasked on the device key that started
   the command, else after a fresh y naming the remote, its URL as git will use it (insteadOf applied) and the refs;
   a force push always asks, naming the commits of the remote branch it discards. Each runs in the background, its
   progress in *vc-process*, and is killed on cancel (its outcome unknown). Every push gives git one refspec,
   `<pinned commit>:refs/heads/<branch>` (no push.default, remote.<n>.push, followTags, mirror or signing); a force
   push leases the commit the question showed. A fetch is refused when a refspec of the remote writes outside its
   own remote-tracking refs; F u fetches the upstream's branch alone, then merges or rebases the commit fetched as m m
   and r e do. The upstream a setup gives the branch is written once the fetch or the push is done. */
const REMOTE = { timeout: 1800000, maxBytes: MAX_BYTES, lossy: true, progress: true };
/* the remote, merge, cherry-pick, revert or rebase command that runs, by repository root: the slot shared with
   jj's remote commands and Scheme's writes */
const busy = Vc.busy;

/* A name Edwin gives git as a remote's or a branch's, as git holds it: no control character, no byte that is not
   UTF-8 (read as U+FFFD), not a switch; a branch's nothing a ref name may not hold, so that it goes into a refspec
   whole. */
const BAD_NAME = /[\u0000-\u001f\u007f�]/;
function remoteOk(n: string): string {
  if (!n || BAD_NAME.test(n) || n.startsWith('-') || !n.isWellFormed()) signal('user-error', `Not a remote name Edwin gives git: ${whole(n)}`);
  return n;
}
function branchOk(n: string): string {
  if (!/^[^\u0000- :~^?*[\\\u007f�]+$/.test(n) || n.startsWith('-') || !n.isWellFormed()) signal('user-error', `Not a branch name Edwin gives git: ${whole(n)}`);
  return n;
}
/* R's remotes, by name: those its configuration (a read) gives a URL, but a name remoteOk refuses. */
async function readRemotes(r: VcRepo): Promise<string[]> {
  const x = await Vc.run(r, ['config', '--null', '--name-only', '--get-regexp', '^remote\\..+\\.url$'], { ...READ, lossy: true });
  if (x.code === 1 && !badRead(x)) return [];
  if (x.code !== 0 || badRead(x)) failed(x, 'git config');
  const names = new Set<string>();
  for (const k of x.out.split('\0')) {
    const m = /^remote\.(.+)\.url$/s.exec(k);
    if (m && !BAD_NAME.test(m[1]) && !m[1].startsWith('-')) names.add(m[1]);
  }
  return [...names];
}
/* BRANCH's upstream: its remote ('.' for a local branch), the branch there (refs/heads/NAME) and the
   remote-tracking ref that follows it; null when it has none, or one that names no branch. */
interface GitUpstream { remote: string; ref: string; tracking: string }
async function upstreamOf(r: VcRepo, branch: string): Promise<GitUpstream | null> {
  const x = await Vc.run(r, ['for-each-ref', '--format=%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)', 'refs/heads/' + branch], { ...READ, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git for-each-ref');
  for (const l of x.out.split('\n')) {
    const [ref, tracking, remote, merge] = l.split('\0');
    if (ref !== 'refs/heads/' + branch || !tracking || !remote) continue;
    /* the branch there goes into a refspec: no `:` and nothing else a ref name may not hold */
    if (!/^refs\/heads\/[^\u0000- :~^?*[\\\u007f�]+$/.test(merge) || BAD_NAME.test(remote) || BAD_NAME.test(tracking)) return null;
    return { remote, ref: merge, tracking };
  }
  return null;
}
const upstreamName = (u: GitUpstream) => (u.remote === '.' ? '' : shown(u.remote) + '/') + shown(u.ref.slice(11));
/* The branch a pull or a push is for: HEAD's; a detached HEAD refused. */
async function branchFor(r: VcRepo, doing: string): Promise<string> {
  const b = await currentBranch(r);
  return branchOk(b ?? signal('user-error', `HEAD is detached: check out a branch (b b) to ${doing}`) as never);
}
/* A remote read at PROMPT, origin (else the first) by default; refused when R has none. */
async function askRemote(r: VcRepo, prompt: string): Promise<string> {
  const remotes = await readRemotes(r);
  if (!remotes.length) signal('user-error', `${shown(r.root)} has no remote (git remote add NAME URL adds one)`);
  const name = await ask(prompt, remotes, remotes.includes('origin') ? 'origin' : remotes[0], true);
  return remotes.includes(name) ? name : signal('user-error', `Not a remote: ${shown(name)}`) as never;
}
async function configValue(r: VcRepo, key: string, all = false) {
  const x = await Vc.run(r, ['config', '--null', all ? '--get-all' : '--get', key], READ);
  if (x.code === 1 && !badRead(x)) return '';
  if (x.code !== 0 || badRead(x)) failed(x, 'git config');
  return x.out;
}
const values = (s: string) => s.split('\0').slice(0, -1);
/* The URLs git uses for REMOTE (PUSH: to push), insteadOf and pushInsteadOf applied; null when there is no such
   remote. */
async function remoteUrls(r: VcRepo, remote: string, push = false): Promise<string[] | null> {
  const x = await Vc.run(r, ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', '--end-of-options', remote], READ);
  if (x.code === 2 && !badRead(x)) return null; // No remote of that name.
  if (x.code !== 0 || badRead(x) || !x.out) failed(x, 'git remote get-url');
  return x.out.replace(/\n$/, '').split('\n');
}
/* A URL as a question shows it: of an URL with a scheme, the user name and password, the query and the fragment
   left out (they may hold a credential). */
const urlShown = (u: string) => whole(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(u) ? u.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@]*@/, '$1').replace(/[?#].*$/s, '') : u);
/* A proxy as a question shows it: with or without a scheme (git takes `user:password@host:port`), the user name and
   password left out. */
const proxyShown = (p: string) => whole(p.replace(/^((?:[A-Za-z][A-Za-z0-9+.-]*:\/\/)?)[^/]*@/, '$1'));
/* The transport git takes for URL, as git's transport_get reads it: NAME, and HELPER when git runs the remote
   helper git-remote-NAME for it: any `NAME::` (`ssh::` too), and a scheme `NAME://` that is not one of git's own,
   matched as git matches them, case and all (`SSH://` is a helper); else ssh for `host:path`, else a path (file).
   http and https are git's own helpers. */
const SCHEME = '[A-Za-z0-9][A-Za-z0-9+.-]*';
function transportOf(u: string): { name: string; helper: boolean } {
  const helper = new RegExp(`^(${SCHEME})?::`).exec(u);
  if (helper) return { name: helper[1] ?? '', helper: true };
  const scheme = new RegExp(`^(${SCHEME}):\\/\\/`).exec(u)?.[1];
  if (scheme !== undefined) return { name: scheme, helper: !/^(https?|ssh|git|file|git\+ssh|ssh\+git)$/.test(scheme) };
  return { name: /^[^/]+:/.test(u) ? 'ssh' : 'file', helper: false };
}
/* Whether git reaches URL on this machine (a path, or file://), its own hooks run there. */
const isLocal = (u: string) => { const t = transportOf(u); return !t.helper && t.name === 'file'; };
/* The proxy git reaches URL through, as REMOTE's settings (all scopes) give it: remote.<n>.proxy, else the
   http.<url>.proxy whose URL is the longest that URL starts with, else http.proxy; '' for none. */
function proxyOf(settings: { key: string; value: string }[], remote: string, url: string): string {
  const t = transportOf(url);
  if (t.helper || !/^https?$/.test(t.name)) return '';
  let proxy: string | undefined, len = -1;
  for (const { key, value } of settings) {
    if (key === `remote.${remote}.proxy`) return settings.filter(s => s.key === key).at(-1)!.value;
    const m = /^http\.(?:(.+)\.)?proxy$/s.exec(key), base = m?.[1] ?? '';
    if (m && url.startsWith(base) && base.length >= len) { len = base.length; proxy = value; }
  }
  return proxy ?? '';
}
/* The part REF a refspec pattern PAT (one `*` at most) matches: null when it does not. */
function matched(pat: string, ref: string): string | null {
  const i = pat.indexOf('*');
  if (i < 0) return pat === ref ? '' : null;
  const pre = pat.slice(0, i), post = pat.slice(i + 1);
  return ref.length > pre.length + post.length && ref.startsWith(pre) && ref.endsWith(post) ? ref.slice(pre.length, ref.length - post.length) : null;
}
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/* The symbolic refs among REMOTE's remote-tracking refs, `REF -> TARGET`, but its HEAD naming one of them, and
   among DESTS, the refs git writes by name (an explicit refspec's destination, a push's remote-tracking ref), HEAD
   too: git writes through them, to wherever they point. for-each-ref leaves out one whose target is not there, which
   git writes through all the same (creating the target), so DESTS are read one by one (symbolic-ref reads the ref
   itself); git's glob refspecs skip a symbolic destination. */
async function symbolicTracking(r: VcRepo, remote: string, dests: string[]): Promise<string[]> {
  const under = `refs/remotes/${remote}/`;
  const x = await Vc.run(r, ['for-each-ref', '--format=%(refname)%00%(symref)', under], { ...READ, lossy: true });
  if (x.code !== 0 || badRead(x)) failed(x, 'git for-each-ref');
  const named = await Promise.all([...new Set(dests)].map(async d => {
    const y = await Vc.run(r, ['symbolic-ref', '--quiet', '--no-recurse', '--end-of-options', d], { ...READ, lossy: true });
    if (y.code === 1 && !badRead(y)) return [];
    if (y.code !== 0 || badRead(y)) failed(y, 'git symbolic-ref');
    return [`${d} -> ${y.out.trim()}`];
  }));
  return [...x.out.split('\n').flatMap(l => {
    const [ref, to] = l.split('\0');
    return ref?.startsWith(under) && to && !(ref === under + 'HEAD' && to.startsWith(under)) ? [`${ref} -> ${to}`] : [];
  }), ...named.flat()];
}
/* REMOTE as a plan pins it: the URL a fetch uses and those a push does (PUSH), its fetch refspecs, the proxy it is
   reached through, and SIG, all of it with its name, for the witness. Refused: a remote that a remote group of the
   same name shadows (git would fetch the group); a configured URL holding a line break (git lists one URL a line);
   a transport other than git's own, after insteadOf, or a vcs helper (a program git would run); a fetch refspec
   that writes outside the remote's own remote-tracking refs (refs/remotes/REMOTE/) or to its HEAD, and a symbolic
   ref among those (written through; REF, the remote branch pushed or pulled, names its remote-tracking ref); in a project not trusted, a transport setting of the repository's own (Vc.transportConfig)
   and a push to a repository on this machine, whose own hooks git runs (git's switches cannot turn them off). The
   repository's own transport programs are refused by Vc as git runs. */
interface GitRemote { name: string; url: string; push: string[]; specs: string[]; proxy: string; sig: string }
async function remoteRead(r: VcRepo, name: string, push: boolean, ref?: string): Promise<GitRemote> {
  const raw = await Vc.run(r, ['config', '--null', '--get-regexp', `^remote\\.${reEscape(name)}\\.(url|pushurl)$|^url\\..+\\.(insteadof|pushinsteadof)$`], READ);
  if (raw.code !== 0 && raw.code !== 1 || badRead(raw)) failed(raw, 'git config');
  if (values(raw.out).some(e => e.slice(e.indexOf('\n') + 1).includes('\n')))
    signal('user-error', `${whole(name)}'s URL, or a URL rewriting it, holds a line break: fix it with git config`);
  const [urls, pushUrls, specs, group, transport] = await Promise.all([remoteUrls(r, name), push ? remoteUrls(r, name, true) : null,
    configValue(r, `remote.${name}.fetch`, true), configValue(r, `remotes.${name}`, true), Vc.transportConfig(r)]);
  if (!urls || push && !pushUrls) return signal('user-error', `No remote named ${whole(name)}`) as never;
  if (group) signal('user-error', `${whole(name)} is also a remote group (remotes.${whole(name)}), which git would reach instead: run git in a terminal`);
  const vcs = transport.find(s => s.key === `remote.${name}.vcs`);
  if (vcs) signal('user-error', `${whole(name)} names the remote helper ${whole(vcs.value)} (remote.${whole(name)}.vcs): Edwin does not run remote helpers; run git in a terminal`);
  for (const u of [...urls, ...pushUrls ?? []]) {
    const t = transportOf(u);
    if (t.helper) signal('user-error', `${whole(name)}'s URL ${urlShown(u)} runs the remote helper git-remote-${whole(t.name)}: Edwin runs only https, http, ssh, git and local paths; run git in a terminal`);
  }
  const dests: string[] = [];
  for (const s of values(specs)) {
    const dst = s.startsWith('^') ? '' : s.replace(/^\+/, '').split(':')[1];
    if (dst && !dst.startsWith(`refs/remotes/${name}/`))
      signal('user-error', `${whole(name)}'s fetch refspec ${whole(s)} writes outside refs/remotes/${whole(name)}/: fetch it in a terminal`);
    if (dst === `refs/remotes/${name}/HEAD`)
      signal('user-error', `${whole(name)}'s fetch refspec ${whole(s)} writes to refs/remotes/${whole(name)}/HEAD, which git keeps as a symbolic ref: fetch it in a terminal`);
    if (dst && !dst.includes('*')) dests.push(dst);
  }
  const tracking = ref && trackingOf({ specs: values(specs) }, ref);
  if (tracking) dests.push(tracking);
  const symbolic = await symbolicTracking(r, name, dests);
  if (symbolic.length) signal('user-error', `${whole(symbolic[0])} is a symbolic ref: git would write ${whole(name)}'s branch through it; git symbolic-ref --delete removes it`);
  if (push && !Ed.proc.projectTrusted(r.root) && pushUrls!.some(isLocal))
    signal('user-error', `${whole(name)} pushes to a repository on this machine, whose own hooks git would run: trust the project, or push in a terminal`);
  const proxy = [...new Set((push ? pushUrls! : urls).map(u => proxyOf(transport, name, u)))].filter(p => p).map(proxyShown).join(', ');
  return { name, url: urls[0], push: pushUrls ?? [], specs: values(specs), proxy,
    sig: JSON.stringify([name, urls, pushUrls, specs, transport, symbolic]) };
}
/* How a question names where REMOTE is reached: its URLS, and the proxy. */
const reached = (urls: string[], remote: GitRemote) => urls.map(urlShown).join(', ') + (remote.proxy ? ` through the proxy ${remote.proxy}` : '');
/* The remote-tracking ref REMOTE's fetch refspecs give the branch REF there; null for none. */
function trackingOf(remote: { specs: string[] }, ref: string): string | null {
  for (const s of remote.specs) {
    if (s.startsWith('^')) continue;
    const [src, dst] = s.replace(/^\+/, '').split(':'), m = dst ? matched(src, ref) : null;
    if (m !== null) return dst.replace('*', m);
  }
  return null;
}
/* The remote and its branch whose fetch refspecs give the remote-tracking ref TRACKING, as git branch
   --set-upstream-to finds them; null for none. */
async function trackedBy(r: VcRepo, tracking: string): Promise<{ remote: string; ref: string } | null> {
  for (const remote of await readRemotes(r))
    for (const s of values(await configValue(r, `remote.${remote}.fetch`, true))) {
      if (s.startsWith('^')) continue;
      const [src, dst] = s.replace(/^\+/, '').split(':'), m = dst ? matched(dst, tracking) : null;
      const ref = m === null ? '' : src.replace('*', m);
      if (ref.startsWith('refs/heads/') && /^refs\/heads\/[^\u0000- :~^?*[\\\u007f�]+$/.test(ref)) return { remote, ref };
    }
  return null;
}

/* The diagnostics, each a whole line, that say git wanted credentials or a host key it may not ask for here: git's
   own for HTTP (no prompt allowed, or the ones given refused) and ssh's. A server's words (`remote: …`) decide
   nothing. */
const CREDENTIALS = /^(fatal: could not read (Username|Password) for '[^'\n]*': terminal prompts disabled|fatal: Authentication failed for '[^'\n]*'|[^\s:@]+@[^\s:]+: Permission denied \([^)\n]*\)\.|Permission denied \([^)\n]*\)\.|Host key verification failed\.)$/m;
/* git's own diagnostics that it did not reach the remote's repository, so that it sent nothing */
const UNREACHED = /^(fatal: unable to access '[^'\n]*': .*|fatal: '[^'\n]*' does not appear to be a git repository|fatal: repository '[^'\n]*' not found|fatal: Could not read from remote repository\.|ssh: .*|fatal: unable to connect to .*|fatal: protocol error: bad line length character: .*)$/m;
/* git's failure X to reach a remote, WHAT saying what was not done (VERB: what to run in a terminal): unreached when
   it wanted credentials or a host key, which are not asked here, else failed. */
function remoteFailure(x: EdProcResult, what: string, verb: string): VcWriteOutcome {
  const own = x.err.split('\n').filter(l => !l.startsWith('remote:')).join('\n');
  if (CREDENTIALS.test(own))
    return { kind: 'unreached', text: `${what}: ${reason(x)}; git asks no credentials here: they come from your credential helper or ssh agent (git ${verb} in a terminal asks them) (see *vc-process*)` };
  return gitFailed(x, what);
}
/* A fetch's --porcelain lines, `FLAG OLD NEW REF`, for the refs it changed or refused to (`!`): not FETCH_HEAD, not
   one up to date. */
const fetched = (x: EdProcResult) => x.out.split('\n').flatMap(l => {
  const m = /^([^=]) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.+)$/.exec(l);
  return m && m[4] !== 'FETCH_HEAD' ? [{ flag: m[1], old: m[2], now: m[3], ref: m[4] }] : [];
});
type Fetched = ReturnType<typeof fetched>;
/* Whether every ref of LINES is where git said it put it (pruned: gone). */
async function landed(r: VcRepo, lines: Fetched): Promise<boolean> {
  for (const l of lines) if (await resolve(r, l.ref, false) !== (/^0+$/.test(l.now) ? null : l.now)) return false;
  return true;
}
const count = (n: number) => n ? `${n} ref${n === 1 ? '' : 's'} updated` : 'nothing new';
/* The refs of LINES a fetch refused to update, each with why when git's porcelain does not say it: a tag that would
   move, a branch that would not fast-forward. */
async function notUpdated(r: VcRepo, lines: Fetched): Promise<string> {
  const said = await Promise.all(lines.map(async l => {
    const was = !/^0+$/.test(l.old);
    const why = was && l.ref.startsWith('refs/tags/') ? 'would clobber existing tag'
      : was && !await isAncestor(r, l.old, l.now).catch(() => false) ? 'non-fast-forward' : '';
    return shown(l.ref) + (why ? ` (${why})` : '');
  }));
  return said.join(', ');
}
/* A fetch X of FROM that git ended with a failure, LINES its porcelain: what it updated, what it refused to update
   and git's reason. */
async function fetchFailure(r: VcRepo, x: EdProcResult, from: string, lines: Fetched, after = ''): Promise<VcWriteOutcome> {
  const updated = lines.filter(l => l.flag !== '!'), rejected = lines.filter(l => l.flag === '!');
  if (!lines.length) return remoteFailure(x, `Not fetched from ${from}${after}`, 'fetch');
  const why = reason(x), said = why === `exit ${x.code}` ? '' : `: ${why}`;
  return { kind: rejected.length ? 'rejected' : 'unknown',
    text: `Fetched from ${from}: ${count(updated.length)}${rejected.length ? `; not updated: ${await notUpdated(r, rejected)}` : ''}${said}${after} (see *vc-process*)` };
}
/* CHILD running a remote command ARGS as the job NAME: said in the echo area when the remote gives nothing for
   Vc.remoteQuiet (a credential helper waiting, a server saying nothing), with how to cancel it; again after each
   such stretch. Its bound stays REMOTE's. */
async function remoteChild(child: VcWriteChild, name: string, args: string[]): Promise<EdProcResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const quiet = Vc.remoteQuiet, arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { Ed.message(`${name}: waiting on the remote, nothing from it for ${quiet / 1000} s: M-x list-jobs, then c, cancels it`); Ed.scheduleRender(); }, quiet);
  };
  arm();
  try { return await child(args, { ...REMOTE, onOut: arm, onErr: arm }); } finally { clearTimeout(timer); }
}

/* f u, f a: fetch from the remote read (f u), or from every remote but those remote.<n>.skipFetchAll leaves out (f
   a, git fetch --multiple with their names: one added since is not fetched). */
async function fetchAllNames(r: VcRepo): Promise<string[]> {
  const names: string[] = [];
  for (const n of await readRemotes(r)) {
    const x = await Vc.run(r, ['config', '--type=bool', '--get', `remote.${n}.skipFetchAll`], READ);
    if (x.code !== 0 && x.code !== 1 || badRead(x)) failed(x, 'git config');
    if (x.out.trim() !== 'true') names.push(n);
  }
  return names;
}
const fetchKind = (all: boolean): VcWriteOp => ({ backend: 'git', operands: all ? [] : ['remote'], outward: true, command: all ? 'git-fetch-all' : 'git-fetch', async prepare(r, ts, options) {
  takes(options, '', all ? 'git-fetch-all' : 'git-fetch');
  if (!all && ts[0].read !== 'fetch') signal('user-error', 'git-fetch: a remote read for another command');
  const read = async () => {
    const names = all ? await fetchAllNames(r) : [remoteOk(ts[0].value)];
    if (!names.length) signal('user-error', `${shown(r.root)} has no remote (git remote add NAME URL adds one)`);
    return Promise.all(names.map(n => remoteRead(r, n, false)));
  };
  const remotes = await read(), names = remotes.map(x => x.name), sig = JSON.stringify(remotes.map(x => x.sig));
  const from = all ? 'all remotes' : shown(names[0]);
  const question = `Fetch from ${remotes.map(x => `${whole(x.name)} (${reached([x.url], x)}: ${x.specs.map(whole).join(', ') || 'no refspec, its HEAD to FETCH_HEAD alone'})`).join('; ')}?`;
  if (question.length > QUESTION_LENGTH)
    signal('user-error', `Naming the URLs and refspecs a fetch from ${from} reaches makes the question too long: git fetch ${all ? '--all' : whole(names[0])} in a terminal does it`);
  return { class: 'outward', question, name: `Fetching ${from}`, remote: true, shared: await Vc.commonDir(r), refresh: () => refreshViews(r),
    witness: async () => JSON.stringify((await read()).map(x => x.sig)) === sig || isStale(`The remotes or their URLs changed since the plan; nothing fetched from ${from}`),
    async run(child) {
      const x = await remoteChild(child, `Fetching ${from}`, ['fetch', '--progress', '--porcelain', '--no-prune-tags', ...(all ? ['--multiple'] : []), '--end-of-options', ...names]);
      if (ended(x)) return x;
      const lines = fetched(x);
      if (x.code !== 0) return fetchFailure(r, x, from, lines);
      if (!await landed(r, lines)) return { kind: 'unknown', text: `Fetched ${from}, but its refs are not where git said: another write moved them; the status shows where they are` };
      return { kind: 'done', text: `Fetched ${from}: ${count(lines.length)}` };
    } };
} });

/* A configuration value as git parses a boolean that may be something else (git_parse_maybe_bool): true, yes, on
   and false, no, off in any case, '' false, an integer (with a k, m or g unit) true unless 0; null for anything
   else. */
function maybeBool(v: string): boolean | null {
  if (/^(true|yes|on)$/i.test(v)) return true;
  if (v === '' || /^(false|no|off)$/i.test(v)) return false;
  const n = /^\s*([-+]?)(0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)[kmg]?$/i.exec(v);
  return n ? !/^0x0+$|^0+$/i.test(n[2]) : null;
}
/* How F u reconciles a branch with what it fetches, as the user's configuration says it (branch.<b>.rebase, else
   pull.rebase; pull.ff), as git pull parses them: HOW and the switches of git merge it takes; SAID, whether a
   setting says it (when none does, git refuses diverged branches). Refused: a value git refuses, in its words; a
   rebase that keeps merges (git pull in a terminal) or is interactive (r i). AUTO: the upstream setup gives the
   branch rebase=true (branch.autoSetupRebase). */
async function pullHow(r: VcRepo, branch: string, auto: boolean) {
  const pattern = '^branch\\.' + reEscape(branch) + '\\.rebase$|^pull\\.rebase$|^pull\\.ff$';
  const x = await Vc.run(r, ['config', '--null', '--get-regexp', pattern], READ);
  if (x.code !== 0 && x.code !== 1 || badRead(x)) failed(x, 'git config');
  let own: [string, string] | null = null, rebase: [string, string] | null = null, ff: string | null = null;
  for (const entry of values(x.out)) {
    const nl = entry.indexOf('\n'), key = entry.slice(0, nl < 0 ? undefined : nl), value = nl < 0 ? 'true' : entry.slice(nl + 1);
    if (key === 'pull.ff') ff = value; else if (key === 'pull.rebase') rebase = [key, value]; else own = [key, value];   // the last one is git's
  }
  const invalid = (key: string, v: string): never => signal('user-error', `Not pulled: invalid value for '${whole(key)}': '${whole(v)}', git says: set one it takes (git config)`) as never;
  const ffb = ff === null ? true : maybeBool(ff), only = ff === 'only';
  if (ff !== null && ffb === null && !only) invalid('pull.ff', ff);
  const set = auto ? ['branch.autosetuprebase', 'true'] : own ?? rebase;
  let isRebase = false;
  if (set) {
    const [key, v] = set, b = maybeBool(v);
    if (b !== null) isRebase = b;
    else if (v === 'merges' || v === 'm') signal('user-error', `Your git configuration says to pull with ${whole(key)}=${whole(v)}, keeping merges: git pull in a terminal does it`);
    else if (v === 'interactive' || v === 'i') signal('user-error', `Your git configuration says to pull with ${whole(key)}=${whole(v)}, an interactive rebase: f u fetches, then r i rebases interactively`);
    else invalid(key, v);
  }
  isRebase &&= !only;
  return { how: isRebase ? 'rebase' as const : 'merge' as const, mode: only ? 'fast-forward only' : isRebase ? 'rebase' : 'merge',
    ff: only ? ['--ff-only'] : ffb === false ? ['--no-ff'] : [], said: set !== null || ff !== null, key: JSON.stringify([auto ? null : own, rebase, ff]) };
}
/* branch.autoSetupRebase: whether an upstream setup makes the branch rebase on pull, as git's does. */
async function autoRebase(r: VcRepo) {
  return /^(always|remote)$/.test((await configValue(r, 'branch.autoSetupRebase')).replace(/\0$/, ''));
}
/* BRANCH's upstream settings as they are (branch.<b>.remote, merge and rebase), for a witness. */
async function upstreamSettings(r: VcRepo, branch: string) {
  const x = await Vc.run(r, ['config', '--null', '--get-regexp', `^branch\\.${reEscape(branch)}\\.(remote|merge|rebase)$`], READ);
  if (x.code !== 0 && x.code !== 1 || badRead(x)) failed(x, 'git config');
  return x.out;
}
/* Give BRANCH the upstream REF of REMOTE, whose remote-tracking ref is TRACKING (and branch.<b>.rebase=true when
   AUTO), as git's setup writes it: one git branch --set-upstream-to when TRACKING is there (git writes the settings
   together, autoSetupRebase as its own), else each setting. Read again after: an outcome when it is not that
   upstream now. */
async function setUpstream(r: VcRepo, child: VcWriteChild, branch: string, up: GitUpstream, auto: boolean, what: string): Promise<EdProcResult | VcWriteOutcome | null> {
  if (up.tracking && await resolve(r, up.tracking, false)) {
    const x = await child(['branch', `--set-upstream-to=${up.tracking}`, '--', branch], WRITE);
    if (ended(x) || x.code !== 0) return x;
  } else {
    for (const [field, value] of [['remote', up.remote], ['merge', up.ref], ...(auto ? [['rebase', 'true']] : [])]) {
      const x = await child(['config', '--local', '--no-includes', '--replace-all', '--', `branch.${branch}.${field}`, value], WRITE);
      if (ended(x) || x.code !== 0) return x;
    }
  }
  const now = await upstreamOf(r, branch);
  return now && now.remote === up.remote && now.ref === up.ref ? null
    : { kind: 'unknown', text: `${what}; ${shown(branch)}'s upstream was written, but it is ${now ? upstreamName(now) : 'none'} now (a worktree's own setting, or another write)` };
}
/* An error a step of a run raised after git wrote (the fetch done, the push made) as an outcome, after WHAT. */
function afterWrite(e: unknown, what: string): VcWriteOutcome {
  if (e instanceof L.SchemeError && (e.kind === 'vc-write-stale' || e.kind === 'user-error'))
    return { kind: e.kind === 'user-error' ? 'refused' : 'stale', text: `${what}, but ${Ed.errorText(e)}` };
  if (Vc.untrusted(e)) return { kind: 'untrusted', text: `${what}, but ${Ed.errorText(e)}` };
  throw e;
}
/* The commit a rebase pull replays BRANCH's commits from, as git pull --rebase finds it before it fetches: where
   HEAD forked from what TRACKING's reflog says it was (git merge-base --fork-point); null when it finds none. */
async function forkPoint(r: VcRepo, tracking: string): Promise<string | null> {
  const x = await Vc.run(r, ['merge-base', '--fork-point', tracking, 'HEAD'], READ);
  if (badRead(x) || x.code !== 0 && x.code !== 1) failed(x, 'git merge-base');
  return x.code === 0 && /^[0-9a-f]{40,64}$/.test(x.out.trim()) ? x.out.trim() : null;
}

/* F u: fetch the upstream's branch (F u on a branch with no upstream: the remote-tracking branch read, its remote
   and branch as its remote's fetch refspecs give them), then merge (m m) or rebase (r e) the commit fetched, as the
   user's configuration says, a rebase from the fork point as git pull's; a setup gives the branch that upstream
   once the fetch is done and reconciling is known to go on. Refused, before asking, while a merge, a cherry-pick, a
   revert or a rebase is in progress or a conflict is left, and for a rebase with uncommitted changes, as m m and r
   e are. Project trust the merge or the rebase needs (its drivers, its hooks) is asked before the fetch. */
const pullKind = (setup: boolean): VcWriteOp => ({ backend: 'git', operands: setup ? ['ref'] : [], outward: true, command: 'git-pull', async prepare(r, ts, options) {
  takes(options, '', setup ? 'git-pull-setup' : 'git-pull');
  const branch = await branchFor(r, 'pull into it');
  let up: GitUpstream;
  if (setup) {
    const t = ts[0];
    if (t.read !== 'pull') signal('user-error', 'git-pull-setup: a remote branch read for another command');
    const tracking = refUnder(t, 'refs/remotes/'), by = await trackedBy(r, tracking);
    if (!by) return signal('user-error', `No remote's fetch refspec gives ${shown(t.label)}: nothing pulled`) as never;
    up = { ...by, tracking };
  } else {
    const u = await upstreamOf(r, branch);
    if (!u) return signal('user-error', `${shown(branch)} has no upstream: F u asks for one`) as never;
    if (u.remote === '.') return signal('user-error', `${shown(branch)}'s upstream is the local branch ${upstreamName(u)}: m m merges it, r u rebases onto it`) as never;
    up = u;
  }
  const auto = setup && await autoRebase(r), how = await pullHow(r, branch, auto), kind = how.how;
  await seqIdle(r, kind);
  if (kind === 'rebase') await clean(r);
  const remote = await remoteRead(r, remoteOk(up.remote), false, up.ref), from = upstreamName(up), tracked = shown(shortRef(up.tracking));
  if (trackingOf(remote, up.ref) !== up.tracking) signal('user-error', `${tracked} is not where ${shown(up.remote)}'s fetch refspecs put ${shown(up.ref.slice(11))}: nothing pulled`);
  const local = async () => JSON.stringify([await startKey(r), await currentBranch(r), (await pullHow(r, branch, auto)).key, setup && await autoRebase(r), await upstreamSettings(r, branch)]);
  const full = async () => JSON.stringify([await local(), await upstreamOf(r, branch), await resolve(r, up.tracking, false), (await remoteRead(r, up.remote, false, up.ref)).sig]);
  /* the witness starts from what the question was made of: the branch, the pull settings, the upstream and the
     remote as read above */
  let sigLocal = JSON.stringify([await startKey(r), branch, how.key, auto, await upstreamSettings(r, branch)]);
  const sig = JSON.stringify([sigLocal, setup ? await upstreamOf(r, branch) : up, await resolve(r, up.tracking, false), remote.sig]);
  const head = (await resolve(r, 'HEAD'))!;
  const fork = kind === 'rebase' ? await forkPoint(r, up.tracking) : null;
  const changed = 'HEAD, the work tree, the upstream or the pull settings changed since the plan; nothing pulled';
  let stage: 'fetch' | 'local' | 'inner' = 'fetch', inner: VcWritePrepared | null = null;
  const named = from === tracked ? from : `${from}, tracked as ${tracked}`;
  return { class: 'outward', name: `Pulling ${from} into ${shown(branch)}`, remote: true, shared: await Vc.commonDir(r), refresh: () => refreshViews(r),
    question: `Pull ${named} (${reached([remote.url], remote)}) into ${shown(branch)} (${how.mode}${setup ? '; set it as upstream' : ''})?`,
    async witness() {
      if (stage === 'inner') return inner!.witness();
      return (stage === 'fetch' ? await full() === sig : await local() === sigLocal) || isStale(changed);
    },
    async run(child) {
      /* asked before anything is fetched: refused, nothing is */
      await Vc.writeTrust(r, kind);
      const x = await remoteChild(child, `Pulling ${from} into ${shown(branch)}`, ['fetch', '--progress', '--porcelain', '--no-prune-tags', '--end-of-options', up.remote, up.ref]);
      if (ended(x)) return x;
      const lines = fetched(x), oid = /^\* 0+ ([0-9a-f]{40,64}) FETCH_HEAD$/m.exec(x.out)?.[1];
      if (x.code !== 0) return lines.length ? fetchFailure(r, x, shown(up.remote), lines, '; nothing pulled') : remoteFailure(x, 'Not pulled', 'pull');
      if (!oid) return { kind: 'unknown', text: `Fetched ${from}, but git did not say which commit; nothing pulled (see *vc-process*)` };
      const got = `Fetched ${from}`;
      let ff = false, upToDate = false;
      stage = 'local';
      try {
        upToDate = await isAncestor(r, oid, head);
        ff = !upToDate && await isAncestor(r, head, oid);
        if (!upToDate && !ff && kind === 'merge' && (how.ff[0] === '--ff-only' || !how.said))
          return { kind: 'failed', text: how.said ? `${got}; not pulled: ${shown(branch)} and ${from} have diverged, and pull.ff=only allows a fast-forward alone`
            : `${got}; not pulled: ${shown(branch)} and ${from} have diverged, and your git configuration does not say how to reconcile them (pull.rebase, pull.ff)` };
        if (setup) {
          const w = await setUpstream(r, child, branch, up, auto, got);
          if (w) return 'code' in w ? ended(w) ? w : { kind: 'failed', text: `${got}, but its upstream was not set: ${reason(w)}; nothing pulled (see *vc-process*)` } : w;
          sigLocal = await local();
        }
        if (upToDate) return { kind: 'done', text: `${shown(branch)} is up to date with ${from}${setup ? `, now its upstream` : ''}` };
        const st = await seqIdle(r, kind), it = from;
        inner = kind === 'rebase' ? await rebasePlan(r, st, oid, it, [], undefined, undefined, fork ?? undefined)
          : await mergePlan(r, st, { oid, raw: oid, it }, [], await mergeMessage(r, up.ref, oid, urlShown(remote.url).replace(/\/+$/, '').replace(/(.{5})\.git$/, '$1')), how.ff);
        if (await local() !== sigLocal) isStale(changed);
      } catch (e) { return afterWrite(e, got); }
      stage = 'inner';
      /* refused before git started (trust revoked, the state changed): fetched, not merged */
      let started = false;
      let o: EdProcResult | VcWriteOutcome;
      try {
        o = await inner.run(async (args, opts) => { const y = await child(args, opts); started = true; return y; });
      } catch (e) {
        if (started) throw e;
        const k = e instanceof L.SchemeError ? e.kind : '';
        return { kind: Vc.untrusted(e) ? 'untrusted' : k === 'vc-write-stale' ? 'stale' : k === 'user-error' ? 'refused' : 'failed',
          text: `${got}; not ${kind === 'rebase' ? 'rebased' : 'merged'}: ${Ed.errorText(e)}` };
      }
      if ('code' in o || o.kind !== 'done') return o;
      const now = await resolve(r, 'HEAD');
      return { kind: 'done', text: now === head ? `${shown(branch)} is up to date with ${from}`
        : `Pulled ${from} into ${shown(branch)}: now at ${await described(r, now!)}${ff && now === oid ? ' (fast-forward)' : ''}` };
    } };
} });

/* p u and p f: push the current branch, as the commit it is at, to its upstream (p u on a branch with no upstream:
   to the remote read, its branch of the same name, which becomes the upstream once pushed). p f leases the commit
   the remote-tracking branch is at, which the question names with what it discards; refused in a shallow clone
   whose history of the remote branch is cut short, so that the question could not name all it discards. The
   push's source is `<commit>^{commit}`, which no ref name shadows. */
const pushKind = (how: 'push' | 'setup' | 'force'): VcWriteOp => ({ backend: 'git', operands: how === 'setup' ? ['remote'] : [], outward: true, command: how === 'force' ? 'git-push-force' : 'git-push', async prepare(r, ts, options) {
  const name = how === 'push' ? 'git-push' : how === 'setup' ? 'git-push-setup' : 'git-push-force', force = how === 'force';
  takes(options, '', name);
  const branch = await branchFor(r, 'push it'), local = `refs/heads/${branch}`;
  let up: GitUpstream | null = null, remoteName: string;
  if (how === 'setup') {
    if (ts[0].read !== 'push') signal('user-error', `${name}: a remote read for another command`);
    remoteName = remoteOk(ts[0].value);
  } else {
    up = await upstreamOf(r, branch);
    if (!up) return signal('user-error', `${shown(branch)} has no upstream: p u pushes it and sets one`) as never;
    if (up.remote === '.') return signal('user-error', `${shown(branch)}'s upstream is the local branch ${upstreamName(up)}: nothing to push to a remote`) as never;
    remoteName = remoteOk(up.remote);
  }
  const ref = up?.ref ?? local, remote = await remoteRead(r, remoteName, true, ref), to = up ? upstreamName(up) : `${shown(remoteName)}/${shown(branch)}`;
  const tracking = up?.tracking ?? trackingOf(remote, ref), auto = how === 'setup' && await autoRebase(r);
  /* each ref read once: the commits pushed and leased are peeled from what was read, which the witness holds */
  const [raw, trackingAt] = await Promise.all([resolve(r, local, false), tracking ? resolve(r, tracking, false) : null]);
  const [source, lease] = await Promise.all([raw && resolve(r, raw), force && trackingAt ? resolve(r, trackingAt) : null]);
  if (!source) return signal('user-error', `${shown(branch)} has no commit to push`) as never;
  if (force && !lease) signal('user-error', `${to} has not been fetched: f u fetches it, to see what a force push would discard`);
  const sigOf = async (rm?: GitRemote) => JSON.stringify([await currentBranch(r), await resolve(r, local, false), await upstreamOf(r, branch),
    tracking && await resolve(r, tracking, false), (rm ?? await remoteRead(r, remoteName, true, ref)).sig, how === 'setup' && await autoRebase(r)]);
  /* the question's reading: what the witness compares with */
  const sig = JSON.stringify([branch, raw, up, tracking && trackingAt, remote.sig, auto]);
  const localOf = async () => JSON.stringify([await currentBranch(r), await resolve(r, local, false), await upstreamSettings(r, branch)]);
  const localSig = JSON.stringify([branch, raw, await upstreamSettings(r, branch)]), spec = `${source}^{commit}:${ref}`;
  const where = `${to} (${reached(remote.push, remote)}) at ${source.slice(0, 7)}`;
  let question = `Push ${shown(branch)} to ${where}${how === 'setup' ? ', setting its upstream' : ''}?`;
  if (force) {
    const shallow = await Vc.run(r, ['rev-parse', '--is-shallow-repository'], READ);
    if (shallow.code !== 0 || badRead(shallow)) failed(shallow, 'git rev-parse');
    if (shallow.out.trim() === 'true') {
      /* a commit of the remote branch's whose parents this clone lacks: its history cut short there */
      const p = await Vc.run(r, ['rev-list', '--parents', `${source}..${lease}`, '--'], { ...READ, lossy: true });
      if (p.code !== 0 || badRead(p)) failed(p, 'git rev-list');
      if (p.out.split('\n').some(l => l && !l.includes(' ')))
        signal('user-error', `This clone is shallow and ${to}'s history is cut short in it: what a force push would discard cannot be counted; git fetch --unshallow fetches it all`);
    }
    const x = await Vc.run(r, ['rev-list', '--max-count=4', `${source}..${lease}`, '--'], { ...READ, lossy: true }), c = await Vc.run(r, ['rev-list', '--count', `${source}..${lease}`, '--'], { ...READ, lossy: true });
    if (x.code !== 0 || badRead(x)) failed(x, 'git rev-list');
    if (c.code !== 0 || badRead(c)) failed(c, 'git rev-list');
    const n = +c.out.trim(), lost = x.out.split('\n').filter(l => l).slice(0, 3);
    const named = n ? `, discarding ${n} commit${n === 1 ? '' : 's'} of ${to} not in ${shown(branch)}: ` : '';
    const more = n > lost.length ? ` and ${n - lost.length} more` : '';
    question = `Force push ${shown(branch)} to ${where}${named}${n ? (await Promise.all(lost.map(o => described(r, o)))).join(', ') + more : ''}?`;
    if (question.length > QUESTION_LENGTH) question = `Force push ${shown(branch)} to ${where}${named}${lost.map(o => o.slice(0, 7)).join(', ')}${more}?`;
    if (question.length > QUESTION_LENGTH) signal('user-error', `Naming what a force push of ${shown(branch)} would discard makes the question too long: git push --force-with-lease in a terminal does it`);
  }
  let stage: 'push' | 'local' = 'push';
  const job = `${force ? 'Force-pushing' : 'Pushing'} ${shown(branch)} to ${to}`;
  return { class: force ? 'destructive-outward' : 'outward', question, name: job, remote: true, shared: await Vc.commonDir(r),
    refresh: () => refreshViews(r),
    async witness() {
      if (stage === 'local') return await localOf() === localSig || isStale(`${shown(branch)} or its upstream settings changed after the push; its upstream not set`);
      return await sigOf() === sig || isStale(`${shown(branch)}, ${to} or ${shown(remoteName)}'s URLs changed since the plan; nothing pushed`);
    },
    async run(child) {
      const x = await remoteChild(child, job, ['push', '--progress', '--porcelain', '--no-follow-tags', '--no-signed', '--no-mirror', '--no-atomic',
        ...(force ? [`--force-with-lease=${ref}:${lease}`] : []), '--end-of-options', remoteName, spec]);
      if (ended(x)) return x;
      /* --porcelain: `FLAG\tFROM:TO\tSUMMARY` for the ref, once for each URL pushed to */
      const lines = x.out.split('\n').map(l => l.split('\t')).filter(([f, s]) => /^[ +*!=-]$/.test(f) && s === spec);
      const ok = lines.filter(([f]) => f !== '!'), no = lines.filter(([f]) => f === '!'), summary = shown(no[0]?.[2] ?? '');
      const unknown = (why: string): VcWriteOutcome => ({ kind: 'unknown', text: `Not known whether ${shown(branch)} was pushed to ${to}: ${why}; f u fetches it, to see (see *vc-process*)` });
      /* the remote took the pack, then said nothing of the ref: it may have updated it. With several push URLs, one
         that git says nothing of, or not clearly, makes the whole push unknown, whatever the others said */
      const unclear = no.find(([, , s]) => /remote failed to report status|remote end hung up/.test(s ?? ''));
      if (remote.push.length > 1 && (unclear || lines.length < remote.push.length && x.code !== 0))
        return unknown(`at one of its URLs git said ${unclear ? shown(unclear[2]) : `nothing of the ref (${reason(x)})`}, and it may have been pushed there`);
      if (ok.length && (no.length || x.code !== 0)) return { kind: 'unknown', text: `Pushed ${shown(branch)} to ${to} at some of its URLs, not all: ${summary || reason(x)} (see *vc-process*)` };
      if (no.length) {
        if (/\(stale info\)/.test(summary)) return { kind: 'rejected', text: `Not force-pushed: ${to} is no longer where it was when asked (someone pushed): f u fetches it, to see what a force push would discard` };
        if (/\((non-fast-forward|fetch first)\)/.test(summary)) return { kind: 'rejected', text: `Not pushed: ${to} has commits ${shown(branch)} does not: pull them (F u) first, or force push (p f)` };
        if (unclear) return unknown(`${summary}: it may have been pushed`);
        return { kind: 'rejected', text: `Not pushed: ${summary} (see *vc-process*)` };
      }
      if (x.code !== 0 || !ok.length) {
        if (/^error: failed to push some refs/m.test(x.err) && !/^(error|fatal): (?!failed to push some refs)/m.test(x.err))
          return { kind: 'rejected', text: 'Not pushed: the pre-push hook refused it (see *vc-process*)' };
        const own = x.err.split('\n').filter(l => !l.startsWith('remote:')).join('\n');
        /* sent nothing: not reached, credentials wanted; else the remote may have applied it before the connection
           went */
        if (CREDENTIALS.test(own) || UNREACHED.test(own)) return remoteFailure(x, 'Not pushed', 'push');
        return unknown(`git ended without saying (${reason(x)})`);
      }
      if (tracking && await resolve(r, tracking, false) !== source)
        return { kind: 'unknown', text: `Pushed ${shown(branch)} to ${to}, but ${shown(shortRef(tracking))} is not at ${source.slice(0, 7)}: another write moved it` };
      /* with several push URLs, what one of them did: an update rather than one already there */
      const said = ok.find(([f]) => f !== '=') ?? ok[0], flag = said[0], all = ok.length > 1 && ok.some(([f]) => f === '=') && flag !== '=' ? ' (some of its URLs had it already)' : '';
      const did = flag === '=' ? `${to} is already at ${source.slice(0, 7)}: nothing to push`
        : flag === '*' ? `Pushed ${shown(branch)} to ${to}, a new branch there${all}` : `${flag === '+' ? 'Force-pushed' : 'Pushed'} ${shown(branch)} to ${to} (${shown(said[2] ?? '')})${all}`;
      if (how !== 'setup') return { kind: 'done', text: did };
      stage = 'local';
      try {
        const w = await setUpstream(r, child, branch, { remote: remoteName, ref, tracking: tracking ?? '' }, auto, did);
        if (w) return 'code' in w ? ended(w) ? w : { kind: 'failed', text: `${did}; its upstream was not set: ${reason(w)} (see *vc-process*)` } : w;
      } catch (e) { return afterWrite(e, did); }
      return { kind: 'done', text: `${did}; ${to} is now its upstream` };
    } };
} });

/* Run the operation PREP readies (asking what it needs) on the current buffer B's git repository, a jj workspace
   refused (JJ says why): PREP gives what is starting (`Rebasing`) and the operation, or null for nothing.
   The command ends once it has started; when it ends, the repository's status and log buffers are read again and
   what it did is said. One at a time in a repository: STARTING names the command in the refusal while PREP readies
   it. */
async function backgroundOp(jj: string, starting: string, prep: (r: VcRepo, at: HistoryPlace) => Promise<[string, () => Promise<string>] | null>): Promise<false> {
  const b = cur(), r = gitRepo(jj);
  const running = busy.get(r.root);
  if (running) signal('user-error', `${running} still runs in ${shown(r.root)}: see *vc-process*`);
  /* the slot taken before PREP's git reads and questions, so that a second command started meanwhile is refused */
  const at = historyPlace(b), release = Ed.holdWorktreeRepo(r);
  busy.set(r.root, starting);
  let op: [string, () => Promise<string>] | null = null;
  try { op = await prep(r, at); } finally { if (!op) { release?.(); busy.delete(r.root); } }
  if (!op) return false;
  const [what, run] = op;
  busy.set(r.root, what);
  void (async () => {
    let said = '', err: unknown = null;
    try {
      Ed.message(`${what}… (see *vc-process*)`);
      said = await run();
    } catch (e) { err = e; } finally { release?.(); busy.delete(r.root); }
    for (const s of buffersOf(r, 'status')) await refresh(s).catch(Ed.reportError);
    for (const l of buffersOf(r, 'log')) refreshHistory(l);
    if (err) Ed.reportError(err); else Ed.message(said);
    Ed.scheduleRender();
  })();
  return false;
}
Object.assign(Ed.vcWriteOps, {
  'git-fetch': fetchKind(false), 'git-fetch-all': fetchKind(true), 'git-pull': pullKind(false), 'git-pull-setup': pullKind(true),
  'git-push': pushKind('push'), 'git-push-setup': pushKind('setup'), 'git-push-force': pushKind('force'),
});

/* ---------- merge, cherry-pick, revert and rebase: kinds of the write interface ----------
   m m, m a, A A, A s, A a, _ _, _ s, _ a, r e, r u, r r, r s and r a are Scheme (scm/worktree-git.scm); r i and its
   todo stay here. %git-ref-read reads what a start acts on, and says which kind runs: the start, or going on
   (git-sequence-step) when the same operation is in progress already. Each operation is found by its own files
   (rebase-merge or rebase-apply, MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD, the sequencer's todo), each read for
   itself, not by git status's precedence: a start runs with none there, a step with its own operation's and no
   other's (a merge behind a rebase is the rebase's). Each runs in the background, as a commit does (its hooks may
   take long; runLong's bounds), one at a time in a repository with the remote commands; its witness reads HEAD,
   every operation's files and the index and the work tree as git status reads them again right before git runs, and
   anything changed is stale. A skip or an abort asks first, naming the uncommitted changes it discards: the staged
   and conflicted files (git's reset --merge, which keeps other files' unstaged changes), for a rebase's (a hard
   reset) every uncommitted change; one git would refuse (lossOf) or that cannot be named whole (a file marked
   assume-unchanged, one that cannot be verified) is refused. Going on asks when a staged file still holds a
   conflict marker. After git, HEAD, its parents and what is in progress are checked against the plan: anything else
   is unknown, never done. Git's editor takes the message git prepared (keepMessage: GIT_EDITOR=:), or, in a rebase,
   is the frame (rebaseEditor); merge and rebase never stash (--no-autostash), and a rebase moves only its own branch
   (--no-update-refs), keeps no merges (--no-rebase-merges) and squashes nothing (--no-autosquash). Their hooks run in
   a trusted project (owner decision 12); an abort runs none. */
type GitSeqKind = Exclude<GitSeqOp, 'am'>;
/* KEYS: what to do at a stop; EMPTY: at a commit that would be empty, where git's going on refuses for a pick or a
   revert (it takes --allow-empty, which these do not give), and goes on for a rebase. */
const SEQ: Record<GitSeqKind, { name: string; Name: string; doing: string; done: string; skip: string | null; keys: string; empty: string }> = {
  merge: { name: 'merge', Name: 'Merge', doing: 'Merging', done: 'Merged', skip: null, keys: 'm m commits the merge, m a aborts it', empty: '' },
  'cherry-pick': { name: 'cherry-pick', Name: 'Cherry-pick', doing: 'Cherry-picking', done: 'Cherry-picked', skip: 'A s', keys: 'A A goes on, A s skips the commit, A a aborts', empty: 'A s skips the commit, A a aborts' },
  revert: { name: 'revert', Name: 'Revert', doing: 'Reverting', done: 'Reverted', skip: '_ s', keys: '_ _ goes on, _ s skips the commit, _ a aborts', empty: '_ s skips the commit, _ a aborts' },
  rebase: { name: 'rebase', Name: 'Rebase', doing: 'Rebasing', done: 'Rebased', skip: 'r s', keys: 'r r goes on, r s skips the commit, r a aborts', empty: 'r r goes on, r s skips the commit, r a aborts' },
};
const AM = 'finish it in a terminal: git am --continue, --skip or --abort';
/* r i's (native) run in the background */
const seqOp = (prep: (r: VcRepo, at: HistoryPlace) => Promise<[string, () => Promise<string>] | null>) => backgroundOp(JJ_HISTORY, 'A merge, cherry-pick, revert or rebase', prep);
/* Bounds of a merge, cherry-pick, revert or rebase run: a commit's (its hooks may print much and take long). */
const LONG = { timeout: COMMIT_TIMEOUT, lossy: true, kept: COMMIT_KEPT };

/* HEAD for a message: its branch (HEAD when detached) and the commit it is at. */
async function headNow(r: VcRepo): Promise<string> {
  const [branch, oid] = await Promise.all([currentBranch(r), resolve(r, 'HEAD')]);
  return `${branch !== null ? shown(branch) : 'HEAD'} ${oid ? 'at ' + await described(r, oid) : 'has no commit'}`;
}
const headLabel = async (r: VcRepo) => { const b = await currentBranch(r); return b !== null ? shown(b) : 'HEAD'; };
/* The staged files that still hold a conflict marker, as `diff --cached --check` (a read) finds them. */
async function markers(r: VcRepo): Promise<string[]> {
  const x = await Vc.run(r, ['diff', '--cached', '--check'], { ...READ, lossy: true });
  if (badRead(x) || x.code !== 0 && x.code !== 2) failed(x, 'git diff --check');   // 2: it found something
  const files = new Set<string>();
  for (const l of x.out.split('\n')) { const m = /^(.+):\d+: leftover conflict marker$/.exec(l); if (m) files.add(m[1]); }
  return [...files];
}
/* Whether commit A is B or one of its ancestors. */
async function isAncestor(r: VcRepo, a: string, b: string): Promise<boolean> {
  const x = await Vc.run(r, ['merge-base', '--is-ancestor', a, b], READ);
  if (badRead(x) || x.code !== 0 && x.code !== 1) failed(x, 'git merge-base');
  return x.code === 0;
}

/* What is in progress in R, each operation by its own files: the rebase (or git am) and what git status shows first
   (SHOWN, for what is said), the set of operations whose files are there (OPS), MERGE_HEAD's commits, where a
   sequence of picks or reverts began (sequencer/head), whether a merge holds an autostash (MERGE_AUTOSTASH), and
   HEAD (its ref as git holds it, and its commit); KEY compares them all, with the identity on disk of each
   operation's own files (an operation quit and begun again at the same commits is another). A CHERRY_PICK_HEAD at
   the commit a rebase stopped at is the rebase's own (git leaves one where a pick it makes would be empty). */
interface SeqState { rawRef: string | null; oid: string | null; shown: GitSeq | null; rebase: GitSeq | null; ops: Set<GitSeqOp>; heads: string[]; seqHead: string | null; autostash: boolean; key: string }
async function seqState(r: VcRepo): Promise<SeqState> {
  const state = await gitStatePaths(r), [format, , , sq, mh, ...pseudo] = state, abs = (p: string) => p.startsWith('/') ? p : join(r.root, p);
  const [rawRef, oid, shownSeq, past, heads, marks, seqHead] = await Promise.all([statusRef(r), resolve(r, 'HEAD'), readSeq(r, false, state),
    readSeq(r, false, state, true), mergeHeads(r, state), pseudoHeads(r, format, pseudo, p => gitFileLine(r, p)), gitFileLine(r, sq + '/head')]);
  const stamp = (p: string, dir = false) => { try { return Ed.host.files?.stamp?.(abs(p), dir) ?? null; } catch (e) { return null; } };
  const stamps = [stamp(mh), ...pseudo.slice(0, 2).map(p => stamp(p)), stamp(sq, true), stamp(sq + '/head')];
  const rebase = shownSeq && (shownSeq.op === 'rebase' || shownSeq.op === 'am') ? shownSeq : null, ops = new Set<GitSeqOp>();
  if (rebase) ops.add(rebase.op);
  if (heads.length) ops.add('merge');
  if (marks.has('CHERRY_PICK_HEAD') && !(rebase && marks.get('CHERRY_PICK_HEAD') === marks.get('REBASE_HEAD'))) ops.add('cherry-pick');
  if (marks.has('REVERT_HEAD')) ops.add('revert');
  if (past && past.op !== 'merge' && !past.current) ops.add(past.op);   // a sequence stopped between two of its steps
  return { rawRef, oid, shown: shownSeq, rebase, ops, heads, seqHead: OID.test(seqHead) ? seqHead : null, autostash: marks.has('MERGE_AUTOSTASH'),
    key: JSON.stringify([rawRef, oid, rebase ? rebase.rebase?.token ?? rebase.op : null, past, heads, [...marks], seqHead, stamps]) };
}
const inProgress = (op: GitSeqOp) => op === 'am' ? `git am is in progress: ${AM}` : `A ${SEQ[op].name} is in progress: ${SEQ[op].keys}`;
const shownOp = (st: SeqState) => st.shown?.op ?? [...st.ops][0] ?? null;
/* A start of KIND: refused while anything is in progress or a conflict is left, or before the first commit. */
async function seqIdle(r: VcRepo, kind: GitSeqKind): Promise<SeqState> {
  const st = await seqState(r), op = shownOp(st);
  if (op) signal('user-error', inProgress(op));
  await unmerged(r, `No ${SEQ[kind].name} started`);
  if (!st.oid) signal('user-error', `No commit yet: no ${SEQ[kind].name} started`);
  return st;
}
const records = (fs: GitFile[]) => fs.map(f => [f.path, f.orig, f.record]);
/* What a start's witness compares: what is in progress, HEAD, the objects REFS are at, and the index and the work
   tree as git status reads them. */
async function startKey(r: VcRepo, refs: string[] = []): Promise<string> {
  const [st, m, ...at] = await Promise.all([seqState(r), readStatus(r), ...refs.map(ref => resolve(r, ref, false))]);
  return JSON.stringify([st.key, at, records(m.staged), records(m.unstaged), records(m.unmerged)]);
}
/* A merge's or a rebase's target T: the commit it names, pinned; for a ref, its name and the object it was at when
   it was chosen (RAW: an annotated tag's own object), which it must still be at. */
async function seqTarget(r: VcRepo, t: VcWriteOperand): Promise<{ oid: string; raw: string; ref: string | null; it: string }> {
  if (t.kind === 'commit') {
    if (!OID.test(t.value) || await resolve(r, t.value) !== t.value) signal('user-error', `Not a commit: ${shown(t.label)}`);
    return { oid: t.value, raw: t.value, ref: null, it: await described(r, t.value) };
  }
  const ref = refUnder(t, 'refs/'), raw = await resolve(r, ref, false);
  if (!raw || t.oid !== undefined && raw !== t.oid) isStale(`${shown(shortRef(ref))} moved since it was chosen; nothing done`);
  const oid = await resolve(r, raw!) || signal('user-error', `Not a commit: ${shown(t.label)}`) as never;
  return { oid, raw: raw!, ref, it: shown(shortRef(ref)) };
}

/* git's reason a merge, cherry-pick, revert or rebase gave: its first `error:` or `fatal:` line, else its first
   `warning:` line, else its first other line on stderr (an empty pick's `The previous cherry-pick is now empty`),
   else its last on stdout (a revert's `nothing to commit`). */
function seqReason(x: EdProcResult): string {
  const lines = (t: string) => t.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('hint: '));
  const err = lines(x.err), all = [...err, ...lines(x.out)];
  const l = all.find(s => /^(error|fatal): /.test(s)) ?? all.find(s => /^warning: /.test(s)) ?? err[0] ?? lines(x.out).at(-1);
  return l ? shown(l.replace(/^(error|fatal|warning): /, '').replace(/:$/, '')).slice(0, 300) : `exit ${x.code}`;
}
/* What git did, run for KIND. With the operation in progress after it: a stop, said with what to do then: at a
   conflict, at a commit that would be empty (its own keys), with a resolution rerere recorded staged (to check), at a
   message aborted, at a rebase's edit or a failing exec line, any other stop with git's reason; a hook's refusal of a
   merge commit (pre-merge-commit) is rejected. Git failing with nothing changed (SAME; null: not known, for r i) is
   failed, with git's reason, WHAT (`Not merged`) saying what was not done, and, the operation still in progress, where
   it is stopped and its keys; a rebase pre-rebase refused is rejected; git failing with something changed and
   nothing in progress is unknown; else what DONE finds. */
async function seqOutcome(r: VcRepo, kind: GitSeqKind, x: EdProcResult, what: string, same: (() => Promise<boolean>) | null,
  done: () => Promise<VcWriteOutcome>, ed: RebaseEditor | null = null): Promise<VcWriteOutcome | EdProcResult> {
  if (ended(x)) return x;
  const S = SEQ[kind], st = await seqState(r), s = st.shown;
  if (ed && ed.aborted === 'todo' && !st.ops.size) return { kind: 'done', text: 'Rebase aborted (C-c C-k): nothing changed' };
  const unchanged = x.code !== 0 && same !== null && await same(), said = x.err + '\n' + x.out;
  if (s && s.op === kind) {
    const cur = s.current ? commitText(s.current) : null, where = kind === 'merge' ? `The merge${cur ? ' of ' + cur : ''} stopped` : `${S.doing} stopped${cur ? ` at ${cur}${kind === 'rebase' ? ` (${s.step} of ${s.of})` : ''}` : ''}`;
    const files = await conflicted(r), empty = S.skip && /\bis now empty\b/.test(said);
    const stop = files.length ? `${where} with conflicts in ${listed(files)}: resolve them and stage them (s), then ${S.keys}`
      : empty ? `${where}: its changes are in HEAD already, so it would commit nothing: ${S.empty}` : null;
    if (unchanged) return { kind: 'failed', text: `${what}: ${seqReason(x)} (see *vc-process*); ${stop ?? `${where}: ${S.keys}`}` };
    if (stop) return { kind: 'stopped', text: stop };
    const rerere = [...said.matchAll(/^Staged '(.+)' using previous resolution\.$/gm)].map(m => m[1]);
    if (rerere.length) return { kind: 'stopped', text: `${where} with the resolution rerere recorded staged in ${listed(rerere)}: check it, then ${S.keys}` };
    if (ed && ed.aborted === 'message') return { kind: 'stopped', text: `${where}: its message was aborted (C-c C-k), so it keeps the one it had: ${S.keys}` };
    if (kind === 'merge' && x.code !== 0 && /^Not committing merge; use 'git commit' to complete the merge\.$/m.test(said) && await Vc.hooked(r, 'merge'))
      return { kind: 'rejected', text: `A hook refused the merge commit (pre-merge-commit): ${where}, ${S.keys} (see *vc-process*)` };
    if (x.code !== 0) return { kind: 'stopped', text: `${where}: ${seqReason(x)} (see *vc-process*): ${S.keys}` };
    return { kind: 'stopped', text: `${where}: ${S.keys}` };
  }
  if (x.code !== 0) {
    if (same !== null && !unchanged)
      return { kind: 'unknown', text: `${what}: ${seqReason(x)}, but git changed HEAD, the index, the work tree or what is in progress before it failed (see *vc-process*): git status shows what it did` };
    if (kind === 'rebase' && /^The pre-rebase hook refused to rebase\.$/m.test(x.err))
      return { kind: 'rejected', text: 'A hook refused the rebase (pre-rebase); nothing rebased (see *vc-process*)' };
    return { kind: 'failed', text: `${what}: ${inTheWay(x) ?? `${seqReason(x)} (see *vc-process*)`}` };
  }
  return done();
}
/* seqOutcome for r i, said as the native commands say it: its text, or an error. */
async function seqSaid(r: VcRepo, kind: GitSeqKind, x: EdProcResult, what: string, done: () => Promise<string>, ed: RebaseEditor | null = null): Promise<string> {
  if (x.error || x.timedOut) failed(x, `git ${kind}`);
  const o = await seqOutcome(r, kind, x, what, null, async () => ({ kind: 'done', text: await done() }), ed);
  if ('code' in o) return failed(o, `git ${kind}`) as never;
  return o.kind === 'done' || o.kind === 'stopped' ? o.text : signal('process-error', o.text) as never;
}
/* What a start of KIND that git ended with nothing in progress did, checked against the plan by CHECK (null: as
   planned, else why not), said DONE. */
async function seqEnded(r: VcRepo, st: SeqState, check: (now: SeqState) => Promise<string | null>, done: (now: SeqState) => Promise<string>): Promise<VcWriteOutcome> {
  const now = await seqState(r), op = shownOp(now);
  const why = op ? `a ${op === 'am' ? 'git am' : SEQ[op].name} is in progress` : now.rawRef !== st.rawRef ? 'HEAD is on another branch than it was'
    : !now.oid ? 'HEAD has no commit' : await check(now);
  if (why !== null) return { kind: 'unknown', text: `git ended, but not as planned: ${why}, HEAD at ${now.oid ? now.oid.slice(0, 7) : 'nothing'}; git log and git status show what it did` };
  return { kind: 'done', text: await done(now) };
}
/* Run CHILD for a rebase with the frame as git's editors ED, its editor buffers disposed of once git exits. */
async function withEditor(ed: RebaseEditor, run: () => Promise<EdProcResult>): Promise<EdProcResult> {
  try { return await run(); }
  finally {
    for (const b of ed.open) {
      const todo = b.gitTodo as GitTodoPending | undefined;
      if (todo) finishTodo(b, todo, null);
      else Vc.abortMessage(b);
    }
  }
}

/* The message git merge gives a merge of REF (a branch, a remote-tracking branch, a tag) at OID (an annotated tag's
   object, whose message it takes in), as git fmt-merge-msg writes it (a read: the user's merge.log and
   merge.suppressDest are not read); OF: the repository it came from, as git pull names it (its URL, no trailing
   `/` or `.git`), this one by default. */
async function mergeMessage(r: VcRepo, ref: string, oid: string, of = '.'): Promise<string> {
  const [, kind, name] = /^refs\/(heads|remotes|tags)\/(.+)$/.exec(ref) ?? [];
  const what = kind === 'heads' ? `branch '${name}'` : kind === 'remotes' ? `remote-tracking branch '${name}'` : kind === 'tags' ? `tag '${name}'` : `'${ref}'`;
  const x = await Vc.run(r, ['fmt-merge-msg'], { ...READ, lossy: true, input: `${oid}\t\t${what} of ${of}\n` });
  if (x.code !== 0 || badRead(x) || !x.out.trim()) failed(x, 'git fmt-merge-msg');
  return x.out.trim();
}
/* m m: the commit or ref chosen merged into HEAD, with git's own message (--no-edit). A ref is given to git as the
   object it was at when chosen (an annotated tag's object, as git merge would take its name: no fast-forward where
   a tag is not in refs/tags, its message in the merge's), witnessed there right before git runs, with the message
   git would give its name
   (fmt-merge-msg): git never reads the ref, so another write moving it after the witness (a fetch in a linked work
   tree, which has a busy slot of its own) changes nothing merged. A commit is given as its hash. The merge's parents
   are checked after. Local changes git would overwrite stop it (git's refusal); others it carries. */
const mergeKind: VcWriteOp = { backend: 'git', operands: [['ref', 'commit']], async prepare(r, [t], options) {
  takes(options, '', 'git-merge');
  readFor(t, 'merge');
  const st = await seqIdle(r, 'merge'), target = await seqTarget(r, t), refs = target.ref ? [target.ref] : [];
  return mergePlan(r, st, target, refs, target.ref ? await mergeMessage(r, target.ref, target.raw) : null);
} };
/* The merge of TARGET into HEAD (m m's, F u's), at the state ST seqIdle read: git given its object RAW, with MESSAGE
   (null: git's own for a hash) and FF (git merge's switch for pull.ff); the witness reads REFS, which must stay
   where they are. */
async function mergePlan(r: VcRepo, st: SeqState, target: { oid: string; raw: string; it: string }, refs: string[], message: string | null, ff: string[] = []): Promise<VcWritePrepared> {
  const head = await headLabel(r), key = await startKey(r, refs), same = async () => await startKey(r, refs) === key;
  return { class: 'plain', name: `Merging ${target.it} into ${head}`, background: true, refresh: () => refreshViews(r),
    witness: async () => await same() || isStale('HEAD, the index, the work tree or what is merged changed since the plan; nothing merged'),
    async run(child) {
      const x = await child(['merge', '--no-edit', '--no-autostash', ...ff, ...(message !== null ? ['-m', message] : []), '--end-of-options', target.raw], { ...LONG, keepMessage: true });
      let fast = false;
      return seqOutcome(r, 'merge', x, 'Not merged', same, () => seqEnded(r, st, async now => {
        if (now.oid === st.oid) return await isAncestor(r, target.oid, st.oid!) ? null : `HEAD did not move, and has not ${target.oid.slice(0, 7)}`;
        if (now.oid === target.oid && await isAncestor(r, st.oid!, target.oid)) { fast = true; return null; }
        const parents = await parentsOf(r, now.oid!);
        return parents.join(' ') === `${st.oid} ${target.oid}` ? null : `its commit is not a merge of ${st.oid!.slice(0, 7)} and ${target.oid.slice(0, 7)}`;
      }, async now => now.oid === st.oid ? `${head} already has ${target.it}: nothing merged`
        : `Merged ${target.it} into ${head}: now at ${await described(r, now.oid!)}${fast ? ' (fast-forward)' : ''}`));
    } };
}

/* A A and _ _: the commits of a Visual selection (in the order shown: a cherry-pick takes them oldest first, a revert
   newest first), the commit at point, or one or a range `A..B` typed at its prompt, both ends resolved there, so
   only that command's reader can give a range; while one is in progress, it goes on (git-sequence-step). Each makes
   a commit of its own, with git's message. */
const RANGE = /^([0-9a-f]{40,64})\.\.([0-9a-f]{40,64})$/;
/* T refused when %git-ref-read read it for another command than KIND: a commit typed at m m's prompt is not one a
   revert was asked for. */
function readFor(t: VcWriteOperand, kind: GitSeqKind) {
  if (t.read !== undefined && t.read !== kind) signal('user-error', `git-${kind}: a commit read for another command`);
}
const pickKind = (kind: 'cherry-pick' | 'revert'): VcWriteOp => ({ backend: 'git', operands: [], rest: 'commit', async prepare(r, ts, options) {
  takes(options, '', 'git-' + kind);
  const S = SEQ[kind], range = ts.find(t => t.range !== undefined);
  let revs: string[], it: string, n: number;
  if (range) {
    const m = RANGE.exec(range.value);
    if (ts.length !== 1 || range.range !== kind || !m) return signal('user-error', `Not a range typed for git ${kind}: ${shown(range.label)}`) as never;
    for (const end of [m[1], m[2]]) if (await resolve(r, end) !== end) signal('user-error', `Not a commit: ${end.slice(0, 7)}`);
    const x = await Vc.run(r, ['rev-list', '--count', range.value, '--'], { ...READ, lossy: true });
    if (x.code !== 0 || badRead(x)) failed(x, 'git rev-list');
    n = +x.out.trim();
    if (!n) signal('user-error', `${shown(range.label)} holds no commit`);
    revs = [range.value]; it = `${n} commit${n === 1 ? '' : 's'} (${shown(range.label)})`;
  } else {
    if (ts.length > 1 && ts.some(t => t.at === undefined || t.sel === undefined || t.sel !== ts[0].sel)) signal('user-error', `git-${kind}: commits are taken together only from a listing, in the order it shows them`);
    for (const t of ts) readFor(t, kind);
    for (const t of ts) if (!OID.test(t.value) || await resolve(r, t.value) !== t.value) signal('user-error', `Not a commit: ${shown(t.label)}`);
    const shownFirst = [...new Set([...ts].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).map(t => t.value))];   // newest first
    revs = kind === 'cherry-pick' ? shownFirst.reverse() : shownFirst;
    n = revs.length; it = n === 1 ? await described(r, revs[0]) : `${n} commits`;
  }
  const st = await seqIdle(r, kind), key = await startKey(r), same = async () => await startKey(r) === key;
  return { class: 'plain', name: `${S.doing} ${it}`, background: true, refresh: () => refreshViews(r),
    witness: async () => await same() || isStale(`HEAD, the index or the work tree changed since the plan; nothing ${S.done.toLowerCase()}`),
    async run(child) {
      const x = await child([kind, '--no-edit', '--end-of-options', ...revs], { ...LONG, keepMessage: true });
      return seqOutcome(r, kind, x, `Not ${S.done.toLowerCase()}`, same, () => seqEnded(r, st,
        async now => await resolve(r, `${now.oid}~${n}`) === st.oid ? null : `HEAD is not ${n} commit${n === 1 ? '' : 's'} on ${st.oid!.slice(0, 7)}`,
        async () => `${S.done} ${it}: ${await headNow(r)}`));
    } };
} });

/* r e and r u: HEAD rebased onto the commit chosen, or onto its branch's upstream as last fetched, without a todo (the
   interactive rebase is r i's), given to git as the commit pinned when it was chosen; the witness reads the refs
   REFS it was read from, which must be at it, and what ALSO reads (r u: which upstream the branch has), which must
   be what it was when the plan read it (WAS). A work tree
   with uncommitted changes is refused: git would refuse it, or stash it (rebase.autoStash) where an abort could not
   name it. */
async function clean(r: VcRepo) {
  const m = await readStatus(r), dirty = [...m.staged, ...m.unstaged];
  if (dirty.length) signal('user-error', `Not rebased: ${listed(dirty.map(f => f.path))} ${dirty.length === 1 ? 'has' : 'have'} uncommitted changes; commit or stash them (z z) first`);
}
async function rebasePlan(r: VcRepo, st: SeqState, oid: string, it: string, refs: string[], also = async () => '', was = '', from?: string): Promise<VcWritePrepared> {
  await clean(r);
  const now = async () => JSON.stringify([await startKey(r, refs), await also()]);
  const head = await headLabel(r), key = await now(), same = async () => await now() === key;
  for (const ref of refs) if (await resolve(r, ref) !== oid) isStale('What it rebases onto changed since the plan; nothing rebased');
  if (await also() !== was) isStale('What it rebases onto changed since the plan; nothing rebased');
  return { class: 'plain', name: `Rebasing ${head} onto ${it}`, background: true, refresh: () => refreshViews(r),
    witness: async () => await same() || isStale('HEAD, the index, the work tree or what it rebases onto changed since the plan; nothing rebased'),
    async run(child) {
      const ed = rebaseEditor(r);
      const x = await withEditor(ed, () => child(['rebase', '--no-autostash', '--no-update-refs', '--no-rebase-merges', '--no-autosquash', ...(from ? [`--onto=${oid}`, '--end-of-options', from] : ['--end-of-options', oid])], { ...LONG, edit: ed.edit }));
      return seqOutcome(r, 'rebase', x, 'Not rebased', same, () => seqEnded(r, st,
        async now => await isAncestor(r, oid, now.oid!) ? null : `${oid.slice(0, 7)} is not in HEAD's history`,
        async now => now.oid === st.oid ? `${head} is up to date with ${it}: nothing rebased` : `Rebased ${head} onto ${it}: now at ${await described(r, now.oid!)}`), ed);
    } };
}
const rebaseKind: VcWriteOp = { backend: 'git', operands: [['ref', 'commit']], async prepare(r, [t], options) {
  takes(options, '', 'git-rebase');
  readFor(t, 'rebase');
  const st = await seqIdle(r, 'rebase'), target = await seqTarget(r, t);
  return rebasePlan(r, st, target.oid, target.it, target.ref ? [target.ref] : []);
} };
const rebaseUpstreamKind: VcWriteOp = { backend: 'git', operands: [], async prepare(r, _t, options) {
  takes(options, '', 'git-rebase-upstream');
  const st = await seqIdle(r, 'rebase'), branch = await currentBranch(r);
  if (branch === null) signal('user-error', 'HEAD is detached: r e rebases it onto a revision asked for');
  const up = await upstreamOf(r, branch!);
  if (!up) signal('user-error', `${shown(branch!)} has no upstream: r e rebases it onto a revision asked for`);
  const it = upstreamName(up!), oid = await resolve(r, up!.tracking);
  if (!oid) signal('user-error', `${it} has not been fetched: f u fetches it`);
  return rebasePlan(r, st, oid!, it, [up!.tracking], async () => JSON.stringify(await upstreamOf(r, branch!)), JSON.stringify(up));
} };

/* Whether the branch a rebase in R is on (its head-name) is named in UTF-8, as it was read: a file the codec took as
   another encoding (a byte of a name not UTF-8 read as Latin-1) is longer in UTF-8 than it is on disk. */
async function headNameUtf8(r: VcRepo): Promise<boolean> {
  const [, rm, ra] = await gitStatePaths(r), files = Ed.host.files;
  for (const d of [rm, ra]) {
    const file = (d.startsWith('/') ? d : join(r.root, d)) + '/head-name', entry = files?.tree?.entry(file);
    if (!entry) continue;
    const text = await files!.readRegularTextAsync?.(file, 16 << 10);
    if (typeof text !== 'string') return false;
    let n = 0;
    for (const c of text) { const u = c.codePointAt(0)!; n += u < 0x80 ? 1 : u < 0x800 ? 2 : u < 0x10000 ? 3 : 4; }
    return n === entry.size;
  }
  return true;
}
/* What a skip or an abort of KIND discards, git resetting to OID: for a rebase (a hard reset) every uncommitted
   change, else (git's reset --merge, which keeps other files' unstaged changes) the staged and conflicted files.
   Refused, never asked, where git would refuse it: an untracked file a rebase's reset would overwrite, a file with
   changes staged and changes not staged a reset --merge would lose; and where it cannot be named whole: a file
   marked assume-unchanged (git status hides its changes), a file that cannot be verified, an index that cannot.
   CLAUSE names it for the question ('' for nothing); SAME reads it all again. */
async function lossOf(r: VcRepo, kind: GitSeqKind, oid: string, not: string, terminal: string) {
  const hard = kind === 'rebase', mode = hard ? 'hard' : 'mixed';
  const [before, hidden] = await Promise.all([resetRead(r, mode, oid), hard ? null : assumed(r)]);
  const marked = hidden ?? before.hidden;
  if (!before.index) signal('user-error', `${not}: Git's index cannot be verified`);
  if (marked.length)
    signal('user-error', `${not}: ${one(marked, 'is', 'are')} marked assume-unchanged, so git status does not show changes to ${marked.length === 1 ? 'it' : 'them'}; ${terminal} in a terminal does it`);
  const lost = before.files.map(p => pathLabel(gitPath(p))).sort(), kept = before.stagedOnly.map(f => f.path), them = (n: number) => n === 1 ? 'it' : 'them';
  if (lost.length)
    signal('user-error', `${not}: ${terminal} would overwrite ${lost.length === 1 ? 'the untracked file' : 'the untracked files'} ${lost.join(', ')}, which it refuses: move ${them(lost.length)} away first`);
  if (kept.length)
    signal('user-error', `${not}: ${listed(kept)} ${kept.length === 1 ? 'has' : 'have'} changes staged and changes not staged, which ${terminal} refuses to discard; stage ${them(kept.length)} (s) or put ${them(kept.length)} back as staged first`);
  const paths = new Set(hard ? filePaths(before.dirty) : []), places: GitModel['places'] = new Map();
  await statusPlaces(r, paths, places);
  const unknown = [...paths].filter(p => p.endsWith('/') || !places.get(p));
  if (unknown.length) signal('user-error', `${not}: ${listed(unknown)} cannot be verified (a name that is not UTF-8, or a repository of its own); ${terminal} in a terminal does it`);
  return { clause: before.dirty.length ? `discarding the ${hard ? 'uncommitted' : 'staged and conflicted'} changes to ${fileList(before.dirty)}` : '', async same() {
    try { return (await resetRead(r, mode, oid)).key === before.key && (await staleAs(() => statusPlaces(r, paths, places, true)), true); }
    catch (e) { if (e instanceof L.SchemeError && e.kind === 'vc-write-stale') return false; throw e; }
  } };
}

/* m m, A A, _ _ and r r going on with the operation in progress, A s, _ s and r s skipping the commit it stopped at,
   m a, A a, _ a and r a aborting it: options (KIND STEP). Going on is refused while a conflict is left, offers to
   save the repository's changed buffers, and asks when a staged file still holds a conflict marker; a skip and an
   abort always ask, naming what they discard. A rebase's skip or going on may come to a reword or a squash, whose
   message is written in the frame; one whose todo has exec lines needs project trust. */
const STEPS = ['continue', 'skip', 'abort'] as const;
const stepKind: VcWriteOp = { backend: 'git', operands: [], async prepare(r, _t, options) {
  const [k, p] = options.length === 2 && options.every(o => o instanceof L.Sym) ? (options as SchemeSym[]).map(o => o.name) : [];
  const kind = Object.hasOwn(SEQ, k) ? k as GitSeqKind : null, step = (STEPS as readonly string[]).includes(p) ? p as typeof STEPS[number] : null;
  if (!kind || !step || kind === 'merge' && step === 'skip') return signal('user-error', 'git-sequence-step: not the options it takes') as never;
  const S = SEQ[kind], st = await seqState(r), op = shownOp(st);
  const own = kind === 'rebase' ? st.rebase?.op === 'rebase' : !st.rebase && st.ops.has(kind);
  if (!own) signal('user-error', `No ${S.name} in progress${!op ? '' : op === 'am' ? `: git am is (${AM})` : `: a ${SEQ[op].name} is (${SEQ[op].keys})`}`);
  const s = kind === 'rebase' ? st.rebase! : st.shown!, terminal = `git ${kind} --${step}`, not = `No ${S.name} step run`;
  /* a merge behind a rebase is the rebase's own where it stopped at a merge of its todo; another (one begun by hand at
     an edit stop) only its abort, which ends both, takes */
  const ownMerge = kind === 'rebase' && (step === 'abort' || s.rebase?.last === 'merge' || s.rebase?.last === 'm');
  const others = [...st.ops].filter(o => o !== kind && !(ownMerge && o === 'merge'));
  if (others.length) signal('user-error', `A ${S.name} and a ${others.map(o => o === 'am' ? 'git am' : SEQ[o].name).join(' and a ')} are both in progress: finish them with git in a terminal`);
  if (kind === 'merge' ? st.autostash : s.rebase?.autostash)
    signal('user-error', `${not}: git stashed local changes when the ${S.name} began (${S.name}.autoStash), which ending it applies; ${terminal} in a terminal does it`);
  if (kind === 'rebase' && step !== 'abort' && s.rebase?.updateRefs)
    signal('user-error', `${not}: the rebase also moves other branches (update-refs); ${terminal} in a terminal does it`);
  if (kind === 'rebase' && !await headNameUtf8(r))
    signal('user-error', `The name of the branch the rebase is on is not UTF-8; git rebase --${step} in a terminal does it`);
  if (kind === 'rebase' && step !== 'abort' && !s.rebase?.readable) signal('user-error', 'Cannot read the rebase todo; no rebase step run');
  /* the branch a rebase is on is where it began until it ends: another client moving it is refused, as git would
     put it back (an abort) or overwrite it */
  const tip = async () => kind === 'rebase' && s.branch !== null ? await resolve(r, 'refs/heads/' + s.branch, false) : null;
  const tip0 = await tip();
  if (kind === 'rebase' && s.branch !== null && (s.orig === null || tip0 !== s.orig))
    signal('user-error', `${not}: ${whole(s.branch)} is ${tip0 ? 'at ' + await described(r, tip0) : 'gone'}, not at ${s.orig ? await described(r, s.orig) : 'the commit'} where the rebase began; ${terminal} in a terminal would ${step === 'abort' ? 'move it back' : 'overwrite it'}`);
  const at = s.current ? await questioned(r, s.current.oid) : null;
  const changed = `The ${S.name} changed while asking; no ${S.name} step run`;
  let question: string | undefined, save: string | undefined, same: () => Promise<boolean>, target = st.oid!;
  if (step === 'continue') {
    /* the index read before what is said of it: a marker staged after markers() looked is stale, not committed unasked */
    const staged = async () => { const [now, m] = await Promise.all([seqState(r), readStatus(r)]); return JSON.stringify([now.key, records(m.staged), records(m.unmerged)]); };
    const key = await staged();
    same = async () => await staged() === key;
    const files = await conflicted(r), them = files.length === 1 ? 'it' : 'them';
    if (files.length) signal('user-error', `${listed(files)} ${files.length === 1 ? 'is' : 'are'} still in conflict: resolve ${them} and stage ${them} (s) first`);
    const marked = await markers(r);
    if (marked.length) question = `${fileList(marked.map(f => ({ path: f, orig: null })))} still hold${marked.length === 1 ? 's' : ''} a conflict marker: go on with the ${S.name}, committing ${marked.length === 1 ? 'it' : 'them'} as staged?`;
    save = `going on with the ${S.name}`;
  } else {
    if (step === 'abort') target = kind === 'rebase' ? s.orig ?? signal('user-error', 'Cannot tell where the rebase began; git rebase --abort in a terminal aborts it') as never
      : kind === 'merge' ? st.oid! : st.seqHead ?? st.oid!;
    const loss = await lossOf(r, kind, target, not, terminal), with_ = loss.clause ? ', ' + loss.clause : '';
    if (step === 'skip') question = `Skip ${at ?? 'the commit it stopped at'}, leaving it out of the ${S.name} (its changes here and your resolution of them discarded)${with_}?`;
    else if (kind === 'merge') question = `Abort the merge${at ? ' of ' + at : ''}, putting the index and the work tree back as HEAD has them (your resolutions discarded)${with_}?`;
    else if (kind === 'rebase') question = `Abort the rebase, putting ${s.branch !== null ? whole(s.branch) : 'HEAD'} back at ${await questioned(r, target)} (the commits rebased so far and your resolutions discarded)${with_}?`;
    else question = `Abort the ${S.name}, putting HEAD back where it was before it (the commits it made and your resolutions discarded)${with_}?`;
    const key = st.key;
    same = async () => (await seqState(r)).key === key && await loss.same();
  }
  const same0 = same;
  same = async () => await same0() && await tip() === tip0;
  if (question && question.length > QUESTION_LENGTH)
    signal('user-error', `${not}: naming whole what it would ${step === 'continue' ? 'commit' : 'discard'} makes the question longer than ${QUESTION_LENGTH} characters; git status shows it, and ${terminal} in a terminal does it`);
  const doing = step === 'continue' ? `Going on with the ${S.name}` : step === 'skip' ? `Skipping ${s.current ? commitText(s.current) : 'a commit'} in the ${S.name}` : `Aborting the ${S.name}`;
  return { class: question ? 'destructive' : 'plain', question, save, name: doing, background: true, refresh: () => refreshViews(r),
    async witness() {
      if (!await same()) isStale(changed);
      if (kind === 'rebase' && step !== 'abort') {
        const now = (await seqState(r)).rebase?.rebase;
        if (!now?.readable) return signal('user-error', 'Cannot read the rebase todo; no rebase step run') as never;
        if (now.exec && !Ed.proc.projectTrusted(r.root)) signal('user-error', 'Executable rebase todo steps require a trusted project; the todo was not run');
      }
      return true;
    },
    async run(child) {
      if (step === 'abort') {
        const x = await child([kind, '--abort'], { ...LONG, hooks: false });
        if (ended(x)) return x;
        if (x.code !== 0) return await same() ? gitFailed(x, `The ${S.name} is not aborted`)
          : { kind: 'unknown', text: `git ${kind} --abort failed: ${reason(x)}, but changed HEAD, the index or the work tree first (see *vc-process*): git status shows what it did` };
        const [now, ref] = await Promise.all([seqState(r), symbolicHead(r)]), left = shownOp(now);
        const planned = kind === 'rebase' ? s.branch !== null ? 'refs/heads/' + s.branch : null : null;
        const why = left ? `a ${left === 'am' ? 'git am' : SEQ[left].name} is in progress` : now.oid !== target ? `HEAD is at ${now.oid ? now.oid.slice(0, 7) : 'nothing'}, not ${target.slice(0, 7)}`
          : kind === 'rebase' ? ref !== planned ? `HEAD is ${ref === null ? 'detached' : 'on ' + shown(shortRef(ref))}` : null : now.rawRef !== st.rawRef ? 'HEAD is on another branch than it was' : null;
        if (why) return { kind: 'unknown', text: `${S.Name} aborted, but not as planned: ${why}; git status shows where it is` };
        return { kind: 'done', text: `${S.Name} aborted: ${await headNow(r)}` };
      }
      /* a pick or a revert going on makes a commit of the one it stopped at, then one of each left in its todo */
      const n = (step === 'continue' && s.current ? 1 : 0) + s.todo.length;
      const went = async (): Promise<VcWriteOutcome> => {
        const [now, ref] = await Promise.all([seqState(r), symbolicHead(r)]), left = shownOp(now);
        let why: string | null = left ? `a ${left === 'am' ? 'git am' : SEQ[left].name} is in progress` : !now.oid ? 'HEAD has no commit' : null;
        if (!why && kind === 'rebase') {
          const planned = s.branch !== null ? 'refs/heads/' + s.branch : null;
          why = ref !== planned ? `HEAD is ${ref === null ? 'detached' : 'on ' + shown(shortRef(ref))}` : s.onto && !await isAncestor(r, s.onto.oid, now.oid!) ? `${s.onto.hash} is not in HEAD's history` : null;
        } else if (!why) {
          why = now.rawRef !== st.rawRef ? 'HEAD is on another branch than it was'
            : kind === 'merge' ? (await parentsOf(r, now.oid!)).join(' ') !== [st.oid, ...st.heads].join(' ') ? 'its commit is not the merge planned' : null
            : await resolve(r, `${now.oid}~${n}`) !== st.oid ? `HEAD is not ${n} commit${n === 1 ? '' : 's'} on ${st.oid!.slice(0, 7)}` : null;
        }
        if (why) return { kind: 'unknown', text: `The ${S.name} went on, but not as planned: ${why}, HEAD at ${now.oid ? now.oid.slice(0, 7) : 'nothing'}; git log and git status show what it did` };
        return { kind: 'done', text: `${S.Name} done: ${await headNow(r)}` };
      };
      if (kind === 'rebase') {
        if (s.rebase?.exec) await requireExecTrust(r);
        const ed = rebaseEditor(r);
        const x = await withEditor(ed, () => child(['rebase', '--' + step], { ...LONG, edit: ed.edit }));
        return seqOutcome(r, kind, x, `The ${S.name} did not go on`, same, went, ed);
      }
      const x = await child([kind, '--' + step], { ...LONG, keepMessage: true });
      return seqOutcome(r, kind, x, `The ${S.name} did not go on`, same, went);
    } };
} };
Object.assign(Ed.vcWriteOps, {
  'git-merge': mergeKind, 'git-cherry-pick': pickKind('cherry-pick'), 'git-revert': pickKind('revert'),
  'git-rebase': rebaseKind, 'git-rebase-upstream': rebaseUpstreamKind, 'git-sequence-step': stepKind,
});

/* ---------- the interactive rebase and its todo ----------

   r i rebases the commit at point (or one asked for) and those after it up to HEAD, interactively: git writes its
   todo and gives it to the frame, its sequence editor (Vc's edit). The todo is a plain text buffer in
   git-rebase-todo-mode, whose keys change the action of the commit line at point or move it; C-c C-c (Z Z) hands
   the text back to git as it is, C-c C-k (Z Q), or killing the buffer, aborts the rebase. A reword's, a squash's
   or a `fixup -c`'s message git gives the frame too, written in vc-message-mode; a message git asks for after a
   conflict on a pick or an edit is handed back unedited, as `:` would (the git-sequencer's way). Every rebase
   Edwin runs but its abort has the frame as its editors, so a reword left in the todo is reached by r r too. */
interface RebaseEditor { edit: (file: string) => Promise<boolean | null>; aborted: 'todo' | 'message' | null; open: Set<EdBuffer>; todoDue: boolean }
interface GitTodoPending { repo: VcRepo; owns(): boolean; done(text: string | null): void }
/* the steps whose message git asks the frame for, by their todo verb */
const EDITED_STEPS = new Set(['reword', 'r', 'squash', 's', 'fixup', 'f']);

/* The frame as git's editors for a rebase in R: only the todo and COMMIT_EDITMSG of R's own git directory (a
   linked worktree's own), by their true names, are taken; any other file is left unanswered. Only `rebase -i`
   (INTERACTIVE) asks for the todo, once, when it starts: any other frame naming it (an exec line's, one in a
   rebase gone on with) is nobody's and is left unanswered too, so no second todo buffer opens and the todo git
   is working from is not written over. */
function rebaseEditor(r: VcRepo, interactive = false): RebaseEditor {
  const ed: RebaseEditor = { aborted: null, open: new Set(), todoDue: interactive, edit: async file => {
    const px = await Vc.run(r, ['rev-parse', '--git-path', 'rebase-merge/git-rebase-todo', '--git-path', 'COMMIT_EDITMSG', '--git-path', 'rebase-merge/done'], { ...READ, lossy: true });
    if (px.code !== 0 || badRead(px)) failed(px, 'git rev-parse');
    const [todo, msg, done] = px.out.split('\n').slice(0, 3).map(p => truename(p.startsWith('/') ? p : join(r.root, p)));
    const f = truename(file), files = Ed.host.files!;
    if (f === todo) {
      if (!ed.todoDue) return null;
      ed.todoDue = false;
      return editTodo(r, ed, f);
    }
    if (f !== msg) return null;
    const last = (files.read(done) || '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).pop() || '';
    if (!EDITED_STEPS.has(last.split(/\s+/)[0])) return true;
    /* git cleans the message itself, with its own comment character (core.commentChar, `auto` included): it is
       handed back as written. Another rebase's message under the same name gets a name of its own. */
    const base = `*git-rebase-message: ${repoName(r)}*`, b = Ed.getBuffer(base) ? L.call('generate-new-buffer-name', [base]) as string : base;
    const disk = files.readDisk?.(f);
    if (disk?.binary) return signal('file-error', `Not a text message: ${shown(f)}`);
    const check = Vc.repoBinding(r);
    const pending = Vc.message({ name: b, text: (files.readDisk ? disk?.text : files.read(f)) ?? '', comment: '#', raw: true,
      beforeFinish: async () => { check(); } });
    const mb = Ed.getBuffer(b);
    if (mb) ed.open.add(mb);
    const m = await pending;
    if (mb) ed.open.delete(mb);
    if (m === null) { ed.aborted = 'message'; return false; }
    check();
    files.write(f, m, disk ?? undefined);
    return true;
  } };
  return ed;
}
/* Dispose of the rebase's editor buffers when Git exits. */
const rebaseRun = (r: VcRepo, args: string[], ed: RebaseEditor, beforeWrite?: VcRunOptions['beforeWrite']) =>
  withEditor(ed, () => runLong(r, args, { edit: ed.edit, beforeWrite }));

function finishTodo(b: EdBuffer, todo: GitTodoPending, text: string | null) {
  const { ver, dirtyGeneration, readOnly } = b;
  todo.done(text);
  Ed.retireOwnedBuffer(b, () =>
    !b.gitTodo && todo.owns() && b.ver === ver && b.dirtyGeneration === dirtyGeneration && b.readOnly === readOnly);
}

/* The todo FILE of R's rebase in its buffer: true when it is handed back (C-c C-c), false when the rebase is
   aborted. */
function editTodo(r: VcRepo, ed: RebaseEditor, file: string): Promise<boolean> {
  const files = Ed.host.files!, disk = files.readDisk?.(file);
  const text = files.readDisk ? disk?.text ?? null : files.read(file);
  if (text === null || disk?.binary || disk?.encoding.startsWith('utf-16')) signal('file-error', `Could not read ${shown(file)} as a Git todo`);
  const b = freshViewBuffer(`*git-rebase-todo: ${repoName(r)}*`), { name, mode } = b;
  const owned = () => b.name === name && !b.file && !b.shared && !b.brainNote && !b.brainBody && !b.saveLocalBuffer;
  b.text = text!; b.pt = 0; b.modified = false; Ed.clearUndo(b);
  const initialVersion = b.ver, initialDirty = b.dirtyGeneration;
  const untouched = () => b.ver === initialVersion && b.dirtyGeneration === initialDirty;
  if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
  if (!Ed.bufferLive(b) || !owned() || b.mode !== mode || !untouched())
    return signal('user-error', 'The rebase todo buffer was repurposed');
  const owns = () => owned() && b.mode === 'git-rebase-todo-mode';
  try { Ed.switchMajorMode(b, 'git-rebase-todo-mode'); }
  catch (e) {
    Ed.retireOwnedBuffer(b, () => owns() && untouched());
    throw e;
  }
  if (!Ed.bufferLive(b) || !owns()) return signal('user-error', 'The rebase todo buffer was repurposed');
  b.pt = lineStartB(b, b.text.split('\n').findIndex(l => /^\s*[a-z]/.test(l)) + 1 || 1);
  ed.open.add(b);
  return new Promise<boolean>(done => {
    b.gitTodo = { repo: r, owns, done: (draft: string | null) => {
      delete b.gitTodo; ed.open.delete(b);
      let ok = draft !== null;
      if (draft !== null) try { files.write(file, draft, disk ?? undefined); } catch (e) { Ed.reportError(e); ok = false; }
      if (!ok) ed.aborted = 'todo';
      done(ok);
    } } as GitTodoPending;
    Ed.setWindowBuffer(b); Ed.scheduleRender();
    Ed.message('C-c C-c (Z Z) rebases as the todo says, C-c C-k (Z Q) aborts');
  });
}
const todoOfBuffer = (b: EdBuffer) => (b.gitTodo as GitTodoPending | undefined) || signal('user-error', 'No rebase waits for this todo') as never;
/* r i: the commit asked for (point's by default) and its descendants up to HEAD rebased interactively, onto its
   parent (--root for a root commit). */
async function interactivePrep(r: VcRepo, place: HistoryPlace): Promise<[string, () => Promise<string>]> {
  await seqIdle(r, 'rebase');
  const [branch, headOid] = await Promise.all([currentBranch(r), resolve(r, 'HEAD')]), head = branch !== null ? shown(branch) : 'HEAD';
  if (!headOid) signal('user-error', 'No commit yet: nothing to rebase');
  const rev = await ask('Rebase interactively from commit', refNames(await readRefs(r)), place.commit);
  const oid = await commitOf(r, rev), it = await described(r, oid);
  const x = await Vc.run(r, ['merge-base', '--is-ancestor', oid, headOid!], { ...READ, lossy: true });
  if (x.code === 1 && !badRead(x)) signal('user-error', `${it} is not in ${head}'s history: r i rebases a commit of it and those after it`);
  if (x.code !== 0 || badRead(x)) failed(x, 'git merge-base');
  await Vc.offerSave(r, 'rebasing');
  const parent = await resolve(r, oid + '^');
  const args = parent ? ['rebase', '-i', '--end-of-options', parent] : ['rebase', '-i', '--root'];
  return [`Rebasing ${head} interactively from ${it}`, async () => {
    const ed = rebaseEditor(r, true);
    const x = await rebaseRun(r, args, ed);
    return seqSaid(r, 'rebase', x, 'Not rebased', async () => {
      const after = await resolve(r, 'HEAD');
      return after === headOid ? `Nothing rebased: ${head} at ${await described(r, after!)}` : `Rebased ${head} interactively: now at ${await described(r, after!)}`;
    }, ed);
  }];
}

CMD('git-rebase-interactive', '', '', 'Rebase the commit at point, or one asked for, and those after it up to HEAD interactively (r i): their todo is written in a buffer, C-c C-c rebases as it says, C-c C-k aborts. In the background.', () => seqOp(interactivePrep));
/* The todo's line commands are Scheme's (scm/worktree-history.scm), plain edits of this buffer; whatever they
   wrote, the whole text is checked when it is handed to Git. */
L.D('%git-rebase-todo-p', '', 'Whether a rebase waits for the current buffer, its todo.', () => !!cur().gitTodo);
const REBASE_TODO_MAX = 1 << 20;
CMD('git-rebase-todo-finish', '', '', 'Hand the todo back to git as it is (C-c C-c, Z Z): the rebase goes on with it.', async () => {
  const b = cur(), pending = todoOfBuffer(b), text = b.text;
  if (new TextEncoder().encode(text).length > REBASE_TODO_MAX) signal('user-error', 'The rebase todo is too long for Git to be read back; nothing handed to Git');
  if (text.includes('\0')) signal('user-error', 'The rebase todo holds a NUL character; nothing handed to Git');
  if (hasExec(text)) {
    const check = Vc.origin(pending.repo);
    await requireExecTrust(pending.repo);
    check();
  }
  if (b.gitTodo !== pending || b.text !== text) signal('user-error', 'The rebase todo changed while asking; nothing handed to Git');
  finishTodo(b, pending, text);
  return false;
});
CMD('git-rebase-todo-abort', '', '', 'Abort the rebase this todo is for (C-c C-k, Z Q): nothing is changed.', () => {
  const b = cur();
  finishTodo(b, todoOfBuffer(b), null);
  return false;
});
/* A todo buffer killed another way aborts its rebase. */
L.D('git--rebase-todo-killed', '', 'kill-buffer-hook: a rebase todo killed before C-c C-c aborts its rebase.', () => {
  const t = cur().gitTodo as GitTodoPending | undefined;
  if (t) t.done(null);
  return false;
});
L.addHook('kill-buffer-hook', intern('git--rebase-todo-killed'));

/* The commits selected in Visual state in a git buffer, newest first as they are shown (Visual state then left);
   none outside it. In the status buffer only its lists of commits count: the Head, Merge, operation and todo
   lines name a commit too (RET shows it), but one is no commit to pick (HEAD's own, the one being picked). */
const COMMIT_LISTS = new Set(['\0unpulled', '\0unpushed', '\0recent']);
function selectedCommits(b: EdBuffer): { oid: string; at: number }[] {
  const v = b.gitView ? viewOf(b) : undefined;
  if (!v || v.kind === 'ext' || EvilCore.stateOf(b) !== 'visual') return [];
  checkedDisplay(b);
  const [s, e] = EvilCore.visualRange(b, true);
  EvilCore.setState(b, 'motion');
  const commits: { oid: string; at: number }[] = [], last = Math.min(v.rows.length, lineNoB(b, Math.max(s, e - 1)));
  for (let line = lineNoB(b, s); line <= last; ++line) {
    const row = v.rows[line - 1];
    if (v.kind === 'log' || v.kind === 'blame') checkHistoryRow(b, v, line, row);
    if (row.show && !row.stash && (v.kind !== 'status' || COMMIT_LISTS.has(row.sec.id))) commits.push({ oid: row.show, at: line });
  }
  return commits;
}
/* B as the write interface sees it (src/vc-write.ts): the commit or stash on point's row, the commits of the
   Visual selection, or a commit chosen in the minibuffer, valid while B shows the listing it showed when this
   was taken. */
/* A name as a question may show it: no control, format (bidi, zero-width) or separator character either. */
const asked = (s: string) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
(Ed.vcWriteViews ??= {}).git = b => {
  const o = ownedViews.get(b);
  if (!o || o.view.kind === 'ext') return null; // an ext view is another backend's (a jj log)
  const v = viewOf(b), version = o.version, seq = v.seq;
  const commit = (oid: string) => ({ value: oid, label: oid.slice(0, 7) });
  const view: VcWriteView = {
    repo: v.repo,
    listing: () => ownedViews.get(b) === o && ownsView(b, o) && o.view === v && o.version === version && v.seq === seq,
    rows(kind, selection) {
      if (kind === 'file') {
        if (v.kind !== 'status') return [];
        const at = selection ? EvilCore.stateOf(b) === 'visual' ? target(b) : null : here(b).row?.at;
        return at ? [{ value: fileValue(at), label: at.file ? pathPair(at.file.path, at.file.orig) : at.part }] : [];
      }
      if (selection) return kind === 'commit' ? selectedCommits(b).filter(c => OID.test(c.oid)).map(c => ({ ...commit(c.oid), at: c.at })) : [];
      const row = here(b).row;
      if (kind === 'stash' && row?.stash) return [{ value: row.stash.oid, name: row.stash.name, label: `${row.stash.name} ${asked(row.stash.subject)}` }];
      return kind === 'commit' && row?.show && !row.stash && OID.test(row.show) ? [commit(row.show)] : [];
    },
    /* A commit only: a ref offered or a revision typed, given to git after --end-of-options and kept as the
       full hash it names. */
    async choose(kind, prompt, def) {
      if (kind !== 'commit') return signal('user-error', `No ${kind} to choose from in a Git view`);
      const refs = await readRefs(v.repo), rev = await ask(prompt, refNames(refs), def?.value);
      return rev ? { ...commit(await commitOf(v.repo, namedRef(refs, rev) ?? rev)), typed: rev } : null;
    },
  };
  writeViews.set(view, b);
  return view;
};

for (const n of ['git-status-visit', 'git-rebase-interactive', 'git-rebase-todo-finish', 'git-rebase-todo-abort']) L.put(intern(n), 'evil-repeat', intern('abort'));
Ed.MODE_NAMES['git-rebase-todo-mode'] = 'Git Rebase Todo';
Ed.MODE_NAMES['git-status-mode'] = 'Git Status';
Ed.MODE_NAMES['git-log-mode'] = 'Git Log';
Ed.MODE_NAMES['git-revision-mode'] = 'Git Revision';
Ed.MODE_NAMES['git-blame-mode'] = 'Git Blame';

/* ---------- faces ---------- */
interface GitLex { ver: number; from: number; to: number; cls: Uint8Array; names: string[] }
const prevLexSeg = H.lexSeg;
H.lexSeg = (b, from, to, seg, budget) => {
  const gv = ownedViews.get(b)?.view;
  if (!gv || !(VIEW_MODES.has(b.mode) || gv.kind === 'ext' && gv.ext.mode === b.mode)) return prevLexSeg ? prevLexSeg(b, from, to, seg, budget) : null;
  const c = b._glx as GitLex | undefined;
  if (c && c.ver === b.ver && c.from === from && c.to === to) return c;
  const v = gv, text = seg as string, cls = new Uint8Array(text.length);
  let line = lineNoB(b, from);
  /* the first line may start before the segment */
  for (let ls = 0, start = lineStartB(b, line) - from; ls < text.length; line++) {
    let le = text.indexOf('\n', ls); if (le < 0) le = text.length;
    const r = v.rows[line - 1];
    if (r) for (const [a, z, f] of r.spans) if (f) cls.fill(f, Math.max(ls, start + a), Math.min(le, start + z));
    ls = le + 1; start = ls;
  }
  return b._glx = { ver: b.ver, from, to, cls, names: FACES };
};
const CSS = `
.text .git-section { color: var(--fn); font-weight: 700; }
.text .git-dim { color: var(--dim); }
.text .git-branch { color: var(--st); font-weight: 600; }
.text .git-remote { color: var(--rb2); font-weight: 600; }
.text .git-hash { color: var(--dim); }
.text .git-hunk { color: var(--dc); font-weight: 600; }
.text .git-added { color: var(--rb2); }
.text .git-removed { color: var(--rb1); }
`;
Ed.host.page.addStyle('vc-git-css', CSS);
})();
