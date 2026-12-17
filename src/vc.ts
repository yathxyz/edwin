/* Version control for Edwin (docs/steps.md, "The commit message buffer" and "Running git and jj"): the parts
   git and jj share. The buffer a commit message is written in, and the runner every git and jj child goes
   through (Vc.repo, Vc.start, Vc.run), below it.

   Vc.message opens a buffer in vc-message-mode (scm/emacs.scm) holding a message to edit, and gives a promise
   of what the user leaves in it: C-c C-c (vc-message-finish) gives the message without its comment lines,
   cleaned as `git stripspace --strip-comments` cleans it; C-c C-k (vc-message-abort), or killing the buffer,
   gives null. The opener runs the program that takes the message (git commit, jj describe), from TypeScript:
   a Scheme form can finish or abort a message, never open one or say what is done with it.

   The mode shows the summary line (the first line that is neither blank nor a comment) in its own face, the
   characters past vc-message-summary-max-length and a second line that is not blank as warnings, and the
   comment lines (those that start with the opener's comment prefix, `#` for git, `JJ:` for jj) as comments. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { intern, signal, CMD } = L;
const cur = () => E.current;

L.defvar('vc-message-summary-max-length', 68, 'The longest summary line a commit message should have: the characters past it show as a warning (vc-message-mode).');
function maxLength(): number {
  const n = L.get('vc-message-summary-max-length');
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 68;
}

/* White space as git stripspace counts it: space, tab and carriage return only (not \v, \f or Unicode spaces
   such as U+00A0). A blank line holds nothing else. */
const TRAILING_SPACE = /[ \t\r]+$/;
const isBlank = (line: string) => !/[^ \t\r]/.test(line);

/* TEXT without the lines that start with COMMENT, trailing white space and runs of blank lines, as
   `git stripspace --strip-comments` gives it: '' when nothing is left, else it ends in one newline. */
function cleanMessage(text: string, comment: string): string {
  const out: string[] = [];
  let blank = false;
  for (const line of text.split('\n')) {
    if (comment && line.startsWith(comment)) continue;
    const l = line.replace(TRAILING_SPACE, '');
    if (!l) { blank = out.length > 0; continue; }
    if (blank) out.push('');
    blank = false;
    out.push(l);
  }
  return out.length ? out.join('\n') + '\n' : '';
}

/* b.vcMessage: the comment prefix of a buffer whose message an opener waits for, and how to give it the
   message (null: none). Gone once it has its answer. */
function pendingOf(b: EdBuffer): VcPending {
  const p = b.vcMessage;
  if (!p) signal('user-error', 'No commit waits for a message in this buffer');
  return p!;
}
function settle(b: EdBuffer, msg: string | null) {
  const p = b.vcMessage;
  if (!p) return;
  delete b.vcMessage;
  p.done(msg);
}
const messageOwners = new WeakMap<EdBuffer, string>();
function retireMessage(b: EdBuffer, name: string, ver: number, mode = 'vc-message-mode') {
  const { dirtyGeneration, readOnly } = b;
  Ed.retireOwnedBuffer(b, () => b.name === name && b.file === null && b.mode === mode &&
    b.ver === ver && b.dirtyGeneration === dirtyGeneration && b.readOnly === readOnly &&
    !b.shared && !b.brainNote && !b.brainBody && !b.saveLocalBuffer && !b.vcMessage);
}
function abortMessage(b: EdBuffer) {
  const name = messageOwners.get(b);
  if (name === undefined || !b.vcMessage) return;
  messageOwners.delete(b);
  settle(b, null);
  retireMessage(b, name, b.ver);
}

/* Open a buffer named NAME holding TEXT (point at its start) in the selected window, in vc-message-mode, its
   comment lines those that start with COMMENT. The promise gives the cleaned message (RAW: the text as it
   is), or null when the user aborts or kills the buffer. NAME must not name a live buffer: a message is never
   written over another buffer, nor over a message still being written. */
function message(opts: VcMessageOptions): Promise<string | null> {
  const { name, text = '', comment = '#', raw = false, beforeFinish, fresh } = opts;
  if (typeof name !== 'string' || !name) signal('error', 'Vc.message needs a buffer name');
  if (typeof text !== 'string' || typeof comment !== 'string' || !comment) signal('error', 'Vc.message: TEXT is a string and COMMENT a non-empty one');
  if (Ed.getBuffer(name)) signal('user-error', `${name} is already open: finish (C-c C-c) or abort (C-c C-k) the message there first`);
  const b = new Ed.Buffer(name);
  b.rope.reset(text);
  const ver = b.ver;
  Ed.registerBuffer(b);
  try {
    if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
    if (!Ed.bufferLive(b) || b.file !== null || b.name !== name || b.ver !== ver)
      signal('user-error', `${name}: new message buffer was already adopted`);
    Ed.switchMajorMode(b, 'vc-message-mode');
  } catch (e) { retireMessage(b, name, ver, b.mode); throw e; }
  const { promise, resolve } = Promise.withResolvers<string | null>();
  messageOwners.set(b, name);
  b.vcMessage = { comment, raw, beforeFinish, fresh, done: resolve };
  Ed.setWindowBuffer(b); Ed.scheduleRender();
  return promise;
}

/* The message given is the whole buffer: refused while narrowing or a closed fold hides some of it. */
function wholeShown(b: EdBuffer) {
  if (b.restriction) signal('user-error', 'The message buffer is narrowed: widen it (C-x n w) to see the whole message, then finish');
  if (b.folds?.length) signal('user-error', 'The message buffer has closed folds: open them (z R) to see the whole message, then finish');
}
CMD('vc-message-finish', '', '', 'Give the commit message in this buffer to what waits for it, without its comment lines, and kill the buffer (C-c C-c). An empty message is refused.', async () => {
  const key = Ed.takeFreshKey(), b = cur(), p = pendingOf(b);
  wholeShown(b);
  const text = b.text, ver = b.ver, msg = cleanMessage(text, p.comment);
  if (!msg) signal('user-error', 'The message is empty: write one, or abort with C-c C-k');
  const atOrigin = origin(), check = () => {
    atOrigin(); wholeShown(b);
    if (b.vcMessage !== p || b.ver !== ver)
      signal('user-error', 'The commit message changed while asking; nothing committed');
  };
  const pressed = !!key && key.buffer === b && key.ver === ver;
  if (!pressed && p.fresh)
    signal('user-error', 'Only C-c C-c pressed in this buffer finishes its message, not a macro\'s nor a command that changed it first: press C-c C-c here (a fresh C-c C-c); nothing done');
  if (!pressed &&
      !await Ed.yesOrNo(`Finish message ${JSON.stringify(msg.split('\n', 1)[0].slice(0, 120))}?`, check, true)) {
    Ed.message('Message kept open');
    return false;
  }
  check();
  if (p.beforeFinish) { await p.beforeFinish(check, p.raw ? text : msg); check(); }
  const owner = messageOwners.get(b)!;
  messageOwners.delete(b);
  settle(b, p.raw ? text : msg);
  retireMessage(b, owner, b.ver);
  return false;
});
CMD('vc-message-abort', '', '', 'Abort the commit this buffer\'s message is for, and kill the buffer (C-c C-k).', () => {
  const b = cur();
  pendingOf(b);
  const owner = messageOwners.get(b)!;
  messageOwners.delete(b);
  settle(b, null);
  retireMessage(b, owner, b.ver);
  Ed.message('Message aborted');
  return false;
});
/* A message buffer killed another way aborts its message. */
L.D('vc--message-killed', '', 'kill-buffer-hook: a commit message buffer killed before C-c C-c aborts its commit.', () => {
  const b = cur(); messageOwners.delete(b); settle(b, null); return false;
});
L.addHook('kill-buffer-hook', intern('vc--message-killed'));
for (const n of ['vc-message-finish', 'vc-message-abort']) L.put(intern(n), 'evil-repeat', intern('abort'));
L.put(intern('vc-message-finish'), 'cooperative-command', true);

/* ---------- faces ---------- */
const FACES = ['', 'vc-message-summary', 'vc-message-warning', 'cm'];
const F = { SUMMARY: 1, WARNING: 2, COMMENT: 3 };
interface VcLex { ver: number; from: number; to: number; max: number; comment: string; cls: Uint8Array; names: string[] }
const prevLexSeg = H.lexSeg;
H.lexSeg = (b, from, to, seg, budget) => {
  if (b.mode !== 'vc-message-mode') return prevLexSeg ? prevLexSeg(b, from, to, seg, budget) : null;
  const comment = b.vcMessage ? b.vcMessage.comment : '#', max = maxLength();
  const c = b._vlx as VcLex | undefined;
  if (c && c.ver === b.ver && c.from === from && c.to === to && c.max === max && c.comment === comment) return c;
  if (budget && b.rope.length > budget.remaining) return null;
  if (budget) budget.remaining -= b.rope.length;
  const all = budget ? b.rope.slice() : b.text, text = seg, cls = new Uint8Array(text.length);
  /* The summary line: the first that is neither blank nor a comment; the line after it is the second. */
  let summary = -1, second = -1;
  for (let ls = 0; ls < all.length;) {
    let le = all.indexOf('\n', ls); if (le < 0) le = all.length;
    const line = all.slice(ls, le);
    if (!isBlank(line) && !line.startsWith(comment)) { summary = ls; second = le < all.length ? le + 1 : -1; break; }
    ls = le + 1;
  }
  for (let ls = 0; ls < text.length;) {
    let le = text.indexOf('\n', ls); if (le < 0) le = text.length;
    const start = from + ls, line = text.slice(ls, le), lineStart = all.lastIndexOf('\n', start - 1) + 1;
    if (all.startsWith(comment, lineStart)) cls.fill(F.COMMENT, ls, le);
    else if (lineStart === summary) {
      const past = Math.max(ls, Math.min(le, ls + max - (start - lineStart)));
      cls.fill(F.SUMMARY, ls, past); cls.fill(F.WARNING, past, le);
    }
    else if (lineStart === second && !isBlank(line)) cls.fill(F.WARNING, ls, le);
    ls = le + 1;
  }
  return b._vlx = { ver: b.ver, from, to, max, comment, cls, names: FACES };
};
const CSS = `
.text .vc-message-summary { color: var(--fn); font-weight: 600; }
.text .vc-message-warning { color: var(--rb1); text-decoration: underline; }
`;
Ed.host.page.addStyle('vc-css', CSS);

/* ---------- running git and jj ---------- */

/* Only these writes keep Git hooks, and only once the project is trusted. */
const GIT_HOOKED = new Set(['commit', 'push', 'merge', 'rebase', 'cherry-pick', 'revert', 'am']);
/* Hooks relevant to client-side writes (including hooks of commands the sequencer itself starts). */
const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'post-rewrite'];
const SEQ_HOOKS = [...COMMIT_HOOKS, 'pre-merge-commit', 'post-merge', 'pre-rebase', 'post-checkout',
  'applypatch-msg', 'pre-applypatch', 'post-applypatch'];
const WRITE_HOOKS = ['reference-transaction', 'post-index-change', 'pre-auto-gc'];
const HOOK_EVENTS = [...SEQ_HOOKS, ...WRITE_HOOKS, 'pre-push', 'fsmonitor-watchman', 'sendemail-validate',
  'post-update', 'update', 'proc-receive', 'pre-receive', 'post-receive', 'push-to-checkout',
  'p4-changelist', 'p4-prepare-changelist', 'p4-post-changelist', 'p4-pre-submit'];
/* The sequenced operations whose commits may take the message Git has prepared (keepMessage). */
const GIT_SEQUENCER = new Set(['merge', 'rebase', 'cherry-pick', 'revert']);
/* File/index actions cannot run drivers, even for trusted projects: decline conversions needing
   an external filter. Independent commit/sequencer and transport commands retain their grants. */
const GIT_WRITE = new Set([...GIT_HOOKED, 'add', 'apply', 'bisect', 'branch', 'checkout', 'checkout-index', 'clean', 'clone',
  'commit-tree', 'fetch', 'gc', 'hash-object', 'init', 'ls-remote', 'maintenance', 'merge-file', 'mv', 'notes', 'pack-refs',
  'pull', 'read-tree', 'reflog', 'remote', 'repack', 'reset', 'restore', 'rm', 'stash', 'submodule', 'switch',
  'symbolic-ref', 'tag', 'update-index', 'update-ref', 'worktree']);
/* Existing read-only calls to the mixed-purpose builtins. */
function gitWrite(args: string[]): boolean {
  const [sub, a, b, c, d, e] = args;
  // Upstream setup edits the real local config, not the isolated config used for ordinary reads.
  if (sub === 'config' && a === '--local' && b === '--no-includes') {
    if (c === '--null' && d === '--get-regexp' && args.length === 6) return true;
    if (d === '--' && /^branch\..+\.(remote|merge|rebase)$/.test(e) &&
        (c === '--unset-all' && args.length === 6 || (c === '--replace-all' || c === '--add') && args.length === 7)) return true;
    /* a deleted branch's settings, as git branch -d removes them */
    if (c === '--remove-section' && d === '--' && /^branch\..+$/.test(e) && args.length === 6) return true;
  }
  if (sub === 'reflog' && (!a || a === 'show' || args.length === 2 && a === '-p')) return false;
  if (sub === 'symbolic-ref' && a === '--quiet' &&
      (args.length === 3 && b === 'HEAD' || args.length === 4 && b === '--no-recurse' && c === 'HEAD' ||
       /* a remote-tracking ref read by itself, its target there or not (the remote commands) */
       args.length === 5 && b === '--no-recurse' && c === '--end-of-options' && d.startsWith('refs/remotes/'))) return false;
  if (sub === 'remote' && a === 'get-url' &&
      (args.length === 5 && b === '--all' && c === '--end-of-options' ||
       args.length === 6 && b === '--push' && c === '--all' && d === '--end-of-options')) return false;
  return GIT_WRITE.has(sub);
}
/* Transport commands retain only the user's trusted helpers and cannot use the ext:: transport. */
const GIT_TRANSPORT = new Set(['fetch', 'pull', 'push', 'ls-remote', 'remote']);
/* jj git subcommands that reach a remote through a git jj starts: they run with jjTransportEnv. */
const JJ_TRANSPORT = new Set(['fetch', 'push']);
/* the reads of the settings jj git fetch and push choose their remote by (git.fetch, git.push) */
const jjRemoteSetting = (args: string[]) => args.length === 6 && args[0] === 'config' && args[1] === 'list' &&
  (args[2] === 'git.fetch' || args[2] === 'git.push') && args[3] === '-T' && args[4] === 'json(value) ++ "\\n"' && args[5] === '--ignore-working-copy';
/* git subcommands that run a program the repository's configuration names and no setting turns off: difftool's
   and mergetool's tool commands, help's man viewer, the web browser of instaweb and web--browse. Refused. */
const GIT_REFUSED = new Set(['difftool', 'mergetool', 'help', 'instaweb', 'web--browse']);
/* The switches each of them gets after the subcommand: no external diff driver, no textconv driver, a submodule
   shown by its commit only (diff.submodule=diff would diff inside it), and a submodule's work tree not compared
   (`--ignore-submodules=dirty`, which beats a repository's submodule.NAME.ignore). */
const NO_EXT = ['--no-ext-diff', '--no-textconv', '--submodule=short'];
const GIT_AFTER: Record<string, string[]> = {
  diff: [...NO_EXT, '--ignore-submodules=dirty'], 'diff-files': [...NO_EXT, '--ignore-submodules=dirty'], 'diff-index': [...NO_EXT, '--ignore-submodules=dirty'],
  show: NO_EXT, log: NO_EXT, 'diff-tree': NO_EXT,
  status: ['--ignore-submodules=dirty'],
  /* submodule.recurse would grep inside a submodule, by a git under the submodule's own configuration */
  grep: ['--no-textconv', '--no-recurse-submodules'],
  /* blame.ignoreRevsFile, the repository's or the user's (a name relative to the work tree is a file, or a link,
     the repository holds), names a file git reads, dying with its first line when that names no commit: all
     dropped (an empty `-c blame.ignoreRevsFile=` drops none of the others) */
  blame: ['--no-textconv', '--no-ignore-revs-file'], annotate: ['--no-textconv', '--no-ignore-revs-file'],
  /* a submodule fetched or pushed would run git under the submodule's own configuration, which
     transportOverrides does not read */
  fetch: ['--no-recurse-submodules'], pull: ['--no-recurse-submodules'], push: ['--no-recurse-submodules'],
};
/* The keys that name a signature program (gpg.program is gpg.openpgp.program's other name), by the format
   each is for, and the program git runs for a format no configuration names one for. */
const GPG_KEYS: Record<string, string> = { 'gpg.program': 'openpgp', 'gpg.openpgp.program': 'openpgp', 'gpg.ssh.program': 'ssh', 'gpg.x509.program': 'x509' };
/* Before every git subcommand: no pager, no fsmonitor hook, no external diff. git's safe.directory check is
   left as it is: a repository it refuses as unsafe stays refused. */
const GIT_BASE = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', '-c', 'diff.external='];
/* Before every jj subcommand: no pager, no colour, git's diff format (no external diff tool), and no word wrap
   (ui.log-word-wrap would break a template's lines at the spaces in them, also when no terminal is there). */
const JJ_BASE = ['--no-pager', '--color=never', '--config', 'ui.diff-formatter=:git', '--config', 'ui.log-word-wrap=false'];
/* Switches that would undo the above, refused before a `--`: a caller puts what the user typed after one. For
   git, `describe --dirty` and `--broken` too: they compare a submodule's work tree (describe reads no
   diff.ignoreSubmodules, and no switch of its own keeps it out), which runs the submodule's clean filter. */
const UNDOES: Record<VcTool, string[]> = {
  git: ['--ext-diff', '--textconv', '--paginate', '--show-signature', '--submodule', '--ignore-submodules', '--recurse-submodules', '--dirty', '--broken'],
  jj: ['--config', '--config-file', '--config-toml', '--color', '--tool', '--repository', '-R'],
};
/* The child's environment changes. No prompt for credentials (the child has no terminal either), no optional
   index write from a read, no editor (GIT_EDITOR and GIT_SEQUENCE_EDITOR are false but for a rebase given an
   editor, below; a repository's sequence.editor beats GIT_EDITOR, GIT_SEQUENCE_EDITOR beats it), no stray
   repository from Edwin's own environment, and git's messages in English, so an unsafe repository is told apart
   in any locale. */
const ENV: Record<VcTool, Record<string, string | null>> = {
  git: {
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: 'false', GIT_SEQUENCE_EDITOR: 'false', GIT_PAGER: 'cat',
    GIT_DIR: null, GIT_WORK_TREE: null, GIT_COMMON_DIR: null, GIT_INDEX_FILE: null, GIT_OBJECT_DIRECTORY: null,
    GIT_NAMESPACE: null, GIT_QUARANTINE_PATH: null, GIT_CONFIG: null, LC_ALL: null, LANGUAGE: null, LC_MESSAGES: 'C',
    GIT_LITERAL_PATHSPECS: null, GIT_GLOB_PATHSPECS: null, GIT_NOGLOB_PATHSPECS: null, GIT_ICASE_PATHSPECS: null,
  },
  jj: { JJ_EDITOR: 'false', GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'false' },
};
/* An empty GIT_ASKPASS takes precedence over either Git config or SSH_ASKPASS without starting a program. */
const NO_ASKPASS = { GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never' };
// View children start empty, even when the editor was launched from a project shell. Neither
// PATH nor Git's additional command search path includes a directory. GIT_CONFIG_GLOBAL/SYSTEM
// are documented replacements; GIT_CONFIG alone does not isolate a repository's config.
const VIEW_ENV = { LC_ALL: 'C', PATH: '/dev/null', HOME: '/dev/null', XDG_CONFIG_HOME: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_EXEC_PATH: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: 'false', GIT_SEQUENCE_EDITOR: 'false', GIT_PAGER: 'cat' };
function fixedProgram(tool: VcTool): string {
  const path = Ed.host.proc?.vcProgram?.(tool);
  return path?.startsWith('/') ? path : signal('process-error', `No installed absolute ${tool} executable for a worktree operation`);
}

const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
const inDir = (d: string, name: string) => (d === '/' ? '/' : d + '/') + name;
function entryOf(p: string): EdFileEntry | null {
  const tree = Ed.host.files && Ed.host.files.tree;
  if (!tree) return null;
  try { return tree.entry(p); } catch (e) { return null; }
}
const isDirEntry = (e: EdFileEntry | null) => !!e && (e.kind === 'dir' || e.kind === 'link' && !!e.dir);

/* The repository DIR (an absolute path) is in: the nearest directory up from it that holds `.jj` (a jj
   workspace, colocated or not) or `.git` (a directory, or the file of a worktree or submodule), `.jj` first;
   with ONLY 'git', the nearest `.git` alone (so a colocated workspace's git repository). Null outside one, and
   where the host has no file tree (a web frame, edwind). Read from the file system: no process runs, so nothing
   in the repository can run either. */
function repo(dir: string, only?: 'git'): VcRepo | null {
  if (typeof dir !== 'string' || !dir.startsWith('/') || H.remoteFiles?.isPath(dir) || !(Ed.host.files && Ed.host.files.tree)) return null;
  for (let d = dir.replace(/\/+$/, '') || '/'; ; d = parentOf(d)) {
    if (only !== 'git' && isDirEntry(entryOf(inDir(d, '.jj')))) return { vcs: 'jj', root: d };
    const g = entryOf(inDir(d, '.git'));
    if (g && g.kind !== 'other') return { vcs: 'git', root: d };
    if (d === '/') return null;
  }
}

function repoBinding(r: VcRepo) {
  const marker = inDir(r.root, '.' + r.vcs);
  const identity = (p: string) => {
    const e = entryOf(p);
    // Directory timestamps change with normal Git writes such as upstream setup.
    // Listed revisions begin with device and inode. Keep the full revision for a .git pointer file.
    return e && JSON.stringify([e.kind, e.kind === 'dir' ? e.revision?.split(':', 2) : e.revision,
      e.dir ? e.referent?.split(':', 2) : e.referent, e.target]);
  };
  const root = identity(r.root), id = identity(marker);
  return () => {
    Vc.worktreeScopeOf?.(r)?.check();
    if (identity(r.root) !== root || identity(marker) !== id) signal('user-error', 'The repository changed; nothing done');
  };
}
/* Confirmation stays with the issuing window and repository, including legacy callers without a worktree view. */
function origin(r?: VcRepo) {
  const f = E.frame ?? E.implicit, w = f.sel, b = E.current, tab = f.tab, binding = w?.displayBinding;
  const generation = Ed.inputGeneration(), file = b.file, mode = b.mode, dir = b.directory?.dir, view = b.gitView;
  const checkRepo = r && repoBinding(r);
  return () => {
    if ((E.frame ?? E.implicit) !== f || f.tab !== tab || f.sel !== w || w?.buffer !== b || w.displayBinding !== binding ||
        Ed.inputGeneration() !== generation || !Ed.bufferLive(b) || b.file !== file || b.mode !== mode ||
        b.directory?.dir !== dir || b.gitView !== view)
      signal('user-error', 'The command origin changed; nothing done');
    checkRepo?.();
  };
}

/* ---------- *vc-process* ---------- */
const LOG = '*vc-process*', LOG_MAX = 256 * 1024, ERR_KEPT = 8 * 1024;
const shownArg = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
/* TEXT at the end of *vc-process*, which keeps its last LOG_MAX characters, from a line's start. The buffer is
   read-only, never modified and keeps no undo. With BY (a child's progress), TEXT replaces the last OVER
   characters when BY wrote them last: its latest progress line, nothing logged after it. */
let lastBy: object | null = null;
function log(text: string, by: object | null = null, over = 0) {
  let b = Ed.getBuffer(LOG);
  if (!b) { b = Ed.getBufferCreate(LOG); b.readOnly = true; }
  const replace = by !== null && lastBy === by && over <= b.rope.length ? over : 0;
  lastBy = by;
  Ed.editText(b, b.rope.length - replace, replace, text);
  if (b.rope.length > LOG_MAX) {
    const nl = b.rope.indexOf('\n', b.rope.length - LOG_MAX);
    Ed.editText(b, 0, nl < 0 ? b.rope.length - LOG_MAX : nl + 1, '');
  }
  b.modified = false; Ed.clearUndo(b);
}
function ending(x: EdProcExit) {
  if (x.error) return `stopped: ${x.error}`;
  if (x.timedOut) return 'timed out';
  if (x.signal) return `killed by ${x.signal}`;
  return `exit ${x.code}${x.truncated ? ', output cut' : x.stdoutComplete === false ? ', output incomplete' : ''}`;
}
const UNSAFE = /detected dubious ownership in repository/;

/* A child's error output into *vc-process* as it comes: each line once it ends, and meanwhile the latest of the
   progress updates git writes over each other with a carriage return (`Receiving objects:  45% (450/1000)\r`),
   each replacing the one before while nothing else is logged after it. A remote's own text (ssh's, the server's)
   arrives in it as it is: escape sequences, control and format characters are removed, tabs made spaces. */
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-_])?/g, UNSHOWN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
function progressLog() {
  const me = {};
  let tail = '', shownLen = 0;
  const put = (line: string, done: boolean) => {
    const text = line.toWellFormed().replace(ESCAPES, '').replace(/\t/g, ' ').replace(UNSHOWN, '') + '\n';
    log(text, me, shownLen);
    shownLen = done ? 0 : text.length;
  };
  return {
    feed(s: string) {
      tail += s;
      for (let nl = tail.indexOf('\n'); nl >= 0; nl = tail.indexOf('\n')) {
        const line = tail.slice(0, nl).replace(/\r$/, '');
        tail = tail.slice(nl + 1);
        put(line.slice(line.lastIndexOf('\r') + 1), true);
      }
      const segs = tail.split('\r');
      if (segs.length < 2) return;
      /* the latest update a carriage return has ended; one ending the text is kept with it, so that a \r\n split
         across two pieces still ends that line */
      const latest = segs[segs.length - 2];
      if (latest) put(latest, false);
      tail = segs[segs.length - 1] || latest + '\r';
    },
    end() { const t = tail.replace(/\r$/, ''); if (t) put(t.slice(t.lastIndexOf('\r') + 1), true); tail = ''; },
  };
}

/* ARGV started in REPO's root with ENV, logged to *vc-process*: the whole argv when it starts, then its error
   output (the first ERR_KEPT characters; with PROGRESS, all of it as it comes) and how it ended. The exit rejects with user-error when git refuses
   the repository as unsafe (safe.directory): that is shown as it is, never retried. */
/* (WRAP: what starts ARGV, left out of the log) */
function spawnLogged(r: VcRepo, argv: string[], env: Record<string, string | null>, opts: VcRunOptions, wrap: string[] = [], isolated = false): EdProc {
  const { onErr, onOut, progress, ...rest } = opts;
  const scope = Vc.worktreeScopeOf?.(r);
  let err = '';
  const live = progress ? progressLog() : null;
  scope?.check();
  if (scope && r.vcs === 'git') {
    // A malformed .git in this directory must not make Git silently discover an ancestor.
    const ceiling = parentOf(r.root);
    if (!ceiling.includes(':')) env = { ...env, GIT_CEILING_DIRECTORIES: ceiling };
  }
  const launch = isolated ? [fixedProgram(argv[0] as VcTool), ...argv.slice(1)] : [...wrap, ...argv];
  const p = Ed.proc.spawn(launch, {
    ...rest, ...(isolated && { clearEnv: true }), ...(scope ? { cwdHandle: scope.cwd.id } : { cwd: r.root }), env,
    onOut: onOut && (s => { if (!scope?.closed) onOut(s); }),
    onErr: s => {
      if (scope?.closed) return;
      if (err.length < ERR_KEPT) err += s.slice(0, ERR_KEPT + 1 - err.length);
      if (live) live.feed(s); if (onErr) onErr(s);
    },
  });
  if (scope?.closed) p.kill('KILL'); else scope?.children.add(p);
  log(`$ ${argv.map(shownArg).join(' ')}\n  [${p.id}] in ${r.root}\n`);
  const exit = p.exit.then(x => {
    scope?.children.delete(p);
    const e = live ? '' : err.length > ERR_KEPT ? err.slice(0, ERR_KEPT) + '\n…' : err;
    if (live) live.end();
    log(`${e ? e.replace(/\n?$/, '\n') : ''}  [${p.id}] ${ending(x)}\n`);
    scope?.check();
    if (argv[0] === 'git' && x.code === 128 && UNSAFE.test(err)) {
      const why = `git refuses ${r.root} as unsafe: it belongs to another user (safe.directory); see ${LOG}`;
      Ed.message(why);
      return signal('user-error', why) as never;
    }
    return x;
  });
  return { ...p, exit };
}

/* Preflights are strict UTF-8, bounded even when the actual operation has a longer (or no) timeout, and
   fail closed: a timed-out, truncated or incomplete listing is not an empty result. */
async function gitProbe(r: VcRepo, args: string[], what: string, env = ENV.git, allowNone = false): Promise<string> {
  const out: string[] = [];
  // Only the pure discovery/config builtins consume the ordinary protected config, so Git
  // applies its own ownership and safe.directory rules. Never inherit a GIT_* or loader setting.
  const home = Ed.host.dirs?.home ?? Ed.host.proc?.environment?.('HOME');
  const xdg = Ed.host.proc?.environment?.('XDG_CONFIG_HOME');
  const probeEnv = { ...env, PATH: '/dev/null', GIT_EXEC_PATH: '/dev/null', ...(home?.startsWith('/') && { HOME: home }),
    ...(xdg?.startsWith('/') && { XDG_CONFIG_HOME: xdg }) };
  const p = spawnLogged(r, ['git', ...GIT_BASE, ...args], probeEnv,
    { timeout: 5000, maxBytes: 1024 * 1024, onOut: s => { out.push(s); } }, [], true);
  p.closeStdin();
  const x = await p.exit;
  if (x.timedOut || x.truncated || x.stdoutComplete === false || x.error || x.signal ||
      x.code !== 0 && !(allowNone && x.code === 1 && !out.length))
    signal('process-error', `git could not ${what} in ${r.root}: ${ending(x)}; see ${LOG}`);
  return out.join('');
}

interface GitSetting { key: string; value: string; implicit: boolean; local: boolean }
async function gitConfig(r: VcRepo, pattern: string, what: string, pin: string[] = [], env = ENV.git): Promise<GitSetting[]> {
  const text = await gitProbe(r, [...pin, '-c', 'core.hooksPath=/dev/null', 'config', '--show-scope', '--null', '--get-regexp', pattern],
    `list ${what}`, env, true);
  if (!text) return [];
  const parts = text.split('\0'), settings: GitSetting[] = [];
  if (parts.length % 2 !== 1 || parts.at(-1) !== '')
    signal('process-error', `git returned an incomplete config listing for ${r.root}; see ${LOG}`);
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i], item = parts[i + 1], nl = item.indexOf('\n');
    settings.push({ key: nl < 0 ? item : item.slice(0, nl), value: nl < 0 ? '' : item.slice(nl + 1),
      implicit: nl < 0, local: scope === 'local' || scope === 'worktree' });
  }
  return settings;
}

const NO_HOOK_SETTINGS: [string, string][] = [['core.hooksPath', '/dev/null'],
  ...HOOK_EVENTS.map((n): [string, string] => [`hook.${n}.enabled`, 'false'])];
const NO_HOOKS = NO_HOOK_SETTINGS.flatMap(([key, value]) => ['-c', `${key}=${value}`]);

interface GitPlace { root: string; gitDir: string; commonDir: string; hooks: string; object: string; refs: string; data?: Promise<string> }
async function gitPlace(r: VcRepo, read = false): Promise<GitPlace> {
  const root = Vc.worktreeScopeOf?.(r) ? r.root : onDisk(r.root);
  const mismatch = () => signal('user-error', `Git's effective worktree does not match ${r.root}`);
  if (!Ed.host.files || /[\r\n]/.test(root) || !entryOf(inDir(root, '.git'))) mismatch();
  /* Use ordinary discovery for this probe: supplying --git-dir would bypass Git's safe.directory check. */
  const discovery = root === r.root ? r : { vcs: r.vcs, root };
  const out = await gitProbe(discovery, [...(read ? ['-c', 'core.hooksPath=/dev/null'] : []), '--no-lazy-fetch', 'rev-parse', '--path-format=absolute',
    '--is-inside-work-tree', '--show-toplevel', '--absolute-git-dir', '--git-common-dir', '--git-path', 'hooks',
    '--show-object-format', '--show-ref-format'], 'identify the worktree');
  const fields = out.split('\n'), [inside, top, gitDir, commonDir, hooks, object, refs] = fields;
  if (fields.length !== 8 || fields[7] !== '' || inside !== 'true' ||
      ![top, gitDir, commonDir, hooks].every(p => p.startsWith('/') && !p.includes('\r')) || onDisk(top) !== root) mismatch();
  const admin = onDisk(gitDir), common = onDisk(commonDir), scope = Vc.worktreeScopeOf?.(r);
  if (scope && (admin !== scope.gitDir || common !== scope.commonDir)) mismatch();
  if (!scope) {
    const marker = inDir(root, '.git'), e = entryOf(marker);
    if (isDirEntry(e)) { if (onDisk(marker) !== admin) mismatch(); }
    else {
      const file = onDisk(marker), files = Ed.host.files!, bytes = files.readRegularBytes?.(file, 4096);
      const text = bytes ? files.pathFromBytes?.(bytes) : files.readRegular?.(file, 4096);
      const target = text && /^gitdir: ([^\0\r\n]+)(?:\r?\n)?$/.exec(text)?.[1];
      if (!target || onDisk(target.startsWith('/') ? target : inDir(root, target)) !== admin) mismatch();
    }
  }
  return { root, gitDir: admin, commonDir: common, hooks, object, refs };
}

/* A write refused for want of project trust: a user-error, which the write interface tells apart (untrusted). */
const untrusted = new WeakSet<object>();
function untrustedError(text: string): never {
  const e = new L.SchemeError('user-error', text, []);
  untrusted.add(e);
  throw e;
}
/* The project must be allowed to run its own commands before a write can use its drivers or hooks.
   Configuration is checked conservatively: a write may change attributes or enter a sequencer, so the
   paths mentioned by its arguments are not necessarily all the paths Git will pass through drivers. */
/* Whether git SUB would find a hook of its own to run: a hook.* setting, or an executable file (or a link) in the
   hooks directory HOOKSPATH for one of the events it may raise. */
function hookIn(hooksPath: string, sub: string, settings: GitSetting[]): boolean {
  const hooks = sub === 'commit' ? COMMIT_HOOKS : sub === 'push' ? ['pre-push'] : SEQ_HOOKS;
  return GIT_HOOKED.has(sub) && (settings.some(({ key }) => key.startsWith('hook.')) ||
    [...hooks, ...WRITE_HOOKS].some(name => {
      const e = entryOf(inDir(hooksPath, name));
      return e?.kind === 'link' || e?.kind === 'file' && !!(e.mode & 0o111);
    }));
}
/* Whether git SUB, a write, run now in R with its hooks, would find one to run: it runs them only in a trusted
   project. */
async function hooked(r: VcRepo, sub: string): Promise<boolean> {
  if (!Ed.proc.projectTrusted(r.root) || !GIT_HOOKED.has(sub)) return false;
  const git = await gitPlace(r), pin = [`--git-dir=${git.gitDir}`, `--work-tree=${git.root}`];
  return hookIn(git.hooks, sub, await gitConfig(r, '^hook\\..+\\.(event|command)', 'hooks', pin, { ...ENV.git, GIT_COMMON_DIR: git.commonDir }));
}
/* HOOKS false: the write runs none (NO_HOOKS), so only its drivers need trust. */
async function gitWriteTrust(r: VcRepo, hooksPath: string, sub: string, pin: string[], command: number, env = ENV.git, hooks = true): Promise<boolean> {
  if (Ed.proc.projectTrusted(r.root)) return true;
  const settings = await gitConfig(r, '^(filter\\..+\\.(clean|smudge|process|required)|merge\\..+\\.driver|diff\\..+\\.(textconv|command)|gpg\\.|hook\\..+\\.(event|command))',
    'write drivers and hooks', pin, env);
  const treeDrivers = !/^(branch|commit-tree|fetch|ls-remote|pack-refs|push|reflog|remote|symbolic-ref|tag|update-ref)$/.test(sub);
  const signing = treeDrivers || sub === 'commit-tree' || sub === 'push' || sub === 'tag';
  const driver = settings.some(({ key, value, local }) => {
    if (!local) return false;
    if (key.startsWith('gpg.')) return signing && (key === 'gpg.ssh.defaultkeycommand' || Object.hasOwn(GPG_KEYS, key));
    if (!treeDrivers) return false;
    if (/^(merge|diff)\./.test(key)) return true;
    return key.startsWith('filter.') && (key.endsWith('.required') ? !/^(?:false|no|off|0)$/i.test(value) : !!value);
  });
  const hook = hooks && hookIn(hooksPath, sub, settings);
  if (!driver && !hook) return false;
  if (!await Ed.proc.requestProjectTrust(r.root, command)) {
    const programs = driver ? hook ? 'configured drivers and hooks' : 'configured drivers' : 'hooks';
    untrustedError(`git ${sub} in ${r.root} needs project trust to run its ${programs}; not written`);
  }
  return true;
}

// Only declarative settings used to interpret tracked data and display upstream/remote names
// cross into the private config. Never forward includes, command names, helper-specific
// subsections or extension switches that could cause another config file to be opened.
const DATA_KEYS = '^(core\\.(filemode|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf|sparsecheckout|sparsecheckoutcone|excludesfile|attributesfile)|log\\.diffmerges|branch\\..+\\.(remote|merge|pushremote|rebase)|branch\\.autosetuprebase|pull\\.(rebase|ff)|remote\\..+\\.(url|pushurl|fetch|skipfetchall)|remotes\\..+|url\\..+\\.(insteadof|pushinsteadof))$';
const DATA_KEY = new RegExp(DATA_KEYS);
// Keep real local scope: e.g. remote get-url does not recognize command-scope URLs as
// configured remotes. Only DATA_KEY-matched keys enter this encoder. Section and variable
// names are fixed by the allowlist; arbitrary subsection names and values are quoted.
const gitQuote = (s: string) => '"' + s.replace(/["\\]/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\x08/g, '\\b') + '"';
function gitDataLine(key: string, value: string, implicit: boolean): string {
  const first = key.indexOf('.'), last = key.lastIndexOf('.');
  if (/[\x00-\x1f\x7f]/.test(key) || /[\x00-\x07\x0b-\x1f\x7f]/.test(value)) signal('user-error', 'Unsupported control byte in Git data configuration');
  const section = key.slice(0, first) + (first === last ? '' : ' ' + gitQuote(key.slice(first + 1, last)));
  return `[${section}]\n${key.slice(last + 1)}${implicit ? '' : ' = ' + gitQuote(value)}\n`;
}
function viewSettings(r: VcRepo, git: GitPlace, write: boolean) {
  const keys = DATA_KEYS + '|^extensions\\.' + (write ? '|^filter\\..+\\.(clean|smudge|process|required)$' : '');
  return git.data ??= gitConfig(r, keys, 'repository data settings', [`--git-dir=${git.gitDir}`, `--work-tree=${git.root}`],
    { ...ENV.git, GIT_COMMON_DIR: git.commonDir }).then(settings => {
    let data = '';
    const home = Ed.host.dirs?.home ?? Ed.host.proc?.environment?.('HOME');
    const xdg = Ed.host.proc?.environment?.('XDG_CONFIG_HOME') || (home && inDir(home, '.config'));
    // The closed HOME must not turn a globally ignored file into a deletion candidate or
    // change built-in end-of-line conversions. Attributes and excludes are data, not config.
    if (xdg?.startsWith('/')) data = gitDataLine('core.excludesfile', inDir(xdg, 'git/ignore'), false) +
      gitDataLine('core.attributesfile', inDir(xdg, 'git/attributes'), false);
    for (const { key, value, implicit } of settings) {
      if (DATA_KEY.test(key)) {
        const path = key === 'core.excludesfile' || key === 'core.attributesfile';
        if (path && value.startsWith('~/') && !home?.startsWith('/')) signal('user-error', 'Unknown home for a Git data file');
        data += gitDataLine(key, path && value.startsWith('~/') ? inDir(home!, value.slice(2)) : value, implicit);
      } else if (/^extensions\.(objectformat|refstorage|worktreeconfig|relativeworktrees|partialclone|preciousobjects)$/.test(key)) continue;
      else if (key.startsWith('filter.') && write) {
        if (key.endsWith('.required') ? !/^(?:false|no|off|0)$/i.test(value) : !!value)
          signal('user-error', 'This file action cannot run a configured filter; no raw content was written');
      } else signal('user-error', 'Unsupported Git repository extension or configuration key for an isolated worktree');
    }
    return data;
  });
}

// Reads issued together by one pinned source (e.g. the staged and unstaged diff)
// take the same configuration snapshot. Evict before the next microtask, not
// after the child exits: even a still-running probe is not a cache for a later
// request. Distinct scopes never share a child, cancellation, or authority.
const readBatch = new WeakMap<VcRepo, Promise<GitPlace>>();
function readPlace(r: VcRepo, pinned: boolean) {
  if (!pinned) return gitPlace(r, true);
  const pending = readBatch.get(r);
  if (pending) return pending;
  const p = gitPlace(r, true);
  readBatch.set(r, p);
  queueMicrotask(() => readBatch.delete(r));
  return p;
}

/* The settings a command that reaches a remote runs with, so that no program the repository's own configuration
   (local and worktree scopes, the files they include) names for the transport runs (owner decision 12): its
   credential helpers dropped (`credential.helper=` empties the list, the user's own, by URL too, then named again
   in their order). Built-in askpass is disabled; use stock noninteractive SSH unless a trusted project
   can use a custom SSH command from the user's own config. Configuration overrides change the environment (GIT_CONFIG_COUNT, GIT_CONFIG_KEY_N and
   GIT_CONFIG_VALUE_N: command scope, as `-c` is), not switches: *vc-process* logs the command line, anyone on the
   host can read it in /proc, and `-c` cannot name a key holding `=` (a credential.URL.helper's URL may). Refused:
   a remote's uploadpack or receivepack (run here, by the shell, for a remote that is a path) and a core.gitProxy,
   for each of which git takes the first one configured, so that no later setting undoes it; a remote's vcs
   helper that is not a plain name; a core.alternateRefsCommand (run by the shell, when the repository has
   alternates, to list their refs for a fetch's or a push's negotiation; git documents no value that turns it
   off); and a remote whose name starts with `-`, or a remote group (remotes.GROUP) holding such a name:
   `fetch --all`, and a fetch or a push of a group (or of a remote that a group of the same name shadows), start a
   git per name with no `--end-of-options` before it, which takes the name as a switch (`--upload-pack=CMD`). */
async function transportEnv(r: VcRepo, pin: string[], env: Record<string, string | null>, trusted: boolean,
    set: [string, string][] = []): Promise<Record<string, string | null>> {
  const settings = await gitConfig(r,
    '^(credential\\.(.+\\.)?helper|core\\.(sshcommand|askpass|gitproxy|alternaterefscommand)|remote\\..+\\.(uploadpack|receivepack|vcs)|remote\\.-.*|remotes\\..+|http\\.followredirects)$',
    'transport programs', pin, env);
  const helpers: [string, string][] = [];
  let repoSsh = false, repoAskpass = false, userSsh = '';
  let repoHelper = false, repoFollow = false, userFollow: string | undefined;
  const own = (what: string): never => signal('user-error', `${r.root}'s own configuration names ${what}: not run here (see ${LOG})`) as never;
  for (const { key, value, local: ofRepo } of settings) {
    if (/^credential\./.test(key)) {
      if (ofRepo) repoHelper = true;
      else helpers.push([key, value]);
      continue;
    }
    if (key === 'core.sshcommand') {
      if (ofRepo) repoSsh = true; else userSsh = value;   // the last one is Git's
      continue;
    }
    if (key === 'http.followredirects') {
      if (ofRepo) repoFollow = true; else userFollow = value;
      continue;
    }
    if (key === 'core.askpass') {
      if (ofRepo) repoAskpass = true;
      continue;
    }
    if (!ofRepo) continue;
    if (key === 'core.gitproxy') own('a core.gitProxy program');
    if (key === 'core.alternaterefscommand') own('a core.alternateRefsCommand program');
    if (key.startsWith('remote.-')) own('a remote whose name starts with `-`, which git would take as a switch');
    if (key.startsWith('remotes.')) {
      /* git splits a group's value at blanks */
      if (value.split(/[ \t\n]+/).some(n => n.startsWith('-'))) own(`a name starting with \`-\` in the remote group ${key.slice(8)}, which git would take as a switch`);
      continue;
    }
    const m = /^remote\.(.+)\.(uploadpack|receivepack|vcs)$/s.exec(key)!;
    if (m[2] === 'vcs') own(`a remote helper (git-remote-${value}) as ${m[1]}'s vcs`);
    own(`a program as ${m[1]}'s ${m[2]}`);
  }
  if (!trusted) ownTransport(r, await gitConfig(r, TRANSPORT_SETTINGS, 'transport settings', pin, env));
  /* a redirect, to another host too, is not followed (the question named the URL git reaches), unless the user's
     own configuration, or a trusted project's, says how to follow them (a project not trusted may not: see
     ownTransport) */
  if (userFollow === undefined && !(trusted && repoFollow)) set.push(['http.followRedirects', 'false']);
  if (repoHelper) set.push(['credential.helper', ''], ...helpers);
  const customSsh = trusted && userSsh;
  if (repoSsh) set.push(['core.sshCommand', customSsh || 'ssh -oBatchMode=yes']);
  if (repoAskpass) set.push(['core.askPass', '']);
  /* Pin these even if inherited Git/SSH askpass and SSH command variables were set. An arbitrary user
     credential helper or trusted custom SSH command remains responsible for its own UI. */
  return { ...NO_ASKPASS, GIT_SSH_COMMAND: customSsh || 'ssh -oBatchMode=yes', GIT_SSH: null,
    GIT_SSH_VARIANT: customSsh ? null : 'ssh', ...configEnv(set) };
}
/* The settings that bear on how git reaches a remote and what it sends or keeps there: HTTP's (a proxy, a cookie
   file git writes, TLS, headers, name resolution, redirects, by URL too), a remote's proxy and vcs helper, ssh's,
   credential's, protocol's and a bundle URI. A repository's own (local, worktree, included) may set none of them
   for a command that reaches a remote, unless the project is trusted: credential.helper aside (transportEnv drops
   the repository's and keeps the user's), protocol.version (which wire protocol, nothing it reaches or runs) and a
   remote's vcs, which is refused in any scope by the kinds that read it and by transportEnv.
   url.<base>.insteadOf is not among them: the URL it gives is the one the question names. */
const TRANSPORT_SETTINGS = '^(http\\..+|remote\\..+\\.(proxy|proxyauthmethod|vcs)|ssh\\..+|credential\\..+|protocol\\..+|(fetch|transfer)\\.bundleuri)$';
function ownTransport(r: VcRepo, settings: GitSetting[]) {
  for (const { key, local } of settings)
    if (local && !/^credential\.(.+\.)?helper$/s.test(key) && key !== 'protocol.version' && !/^remote\..+\.vcs$/s.test(key))
      signal('user-error', `${r.root}'s own configuration sets ${key}, which a project not trusted may not set for git's transport: trust the project, or run git in a terminal`);
}
async function transportConfig(r: VcRepo) {
  const git = await gitPlace(r);
  const settings = await gitConfig(r, TRANSPORT_SETTINGS, 'transport settings', [`--git-dir=${git.gitDir}`, `--work-tree=${git.root}`],
    { ...ENV.git, GIT_COMMON_DIR: git.commonDir });
  if (!Ed.proc.projectTrusted(r.root)) ownTransport(r, settings);
  return settings.map(({ key, value, local }) => ({ key, value, local }));
}
/* git SUB as Vc.start runs it as a write: whether its drivers or hooks may run, trust asked when they need it. */
async function writeTrust(r: VcRepo, sub: string) {
  const git = await gitPlace(r);
  return gitWriteTrust(r, git.hooks, sub, [`--git-dir=${git.gitDir}`, `--work-tree=${git.root}`], E.running ? E.cmdSeq : -1,
    { ...ENV.git, GIT_COMMON_DIR: git.commonDir });
}
/* SET as a child's environment changes, command scope (GIT_CONFIG_COUNT, GIT_CONFIG_KEY_N, GIT_CONFIG_VALUE_N);
   none for none. They replace any GIT_CONFIG_COUNT Edwin was started with, for that child alone. */
function configEnv(set: [string, string][]): Record<string, string> {
  if (!set.length) return {};
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(set.length) };
  set.forEach(([k, v], n) => { env['GIT_CONFIG_KEY_' + n] = k; env['GIT_CONFIG_VALUE_' + n] = v; });
  return env;
}

/* The absolute path P as the file system resolves it, as jj does: each `..` taken from its directory's true
   name, every symbolic link followed. (The host's names drop `..` as text: with ROOT/.jj a link, the text of
   ../../w/.jj/repo under it names another directory than the one jj reads.) A host with no files reads
   nothing there: P as it is. */
function onDisk(p: string): string {
  const f = Ed.host.files;
  if (!f) return p;
  let at = '/';
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { at = f.truename(at); at = at.slice(0, at.lastIndexOf('/')) || '/'; }
    else at = inDir(at, seg);
  }
  return f.truename(at);
}
/* A jj workspace's repository directory, by its true name: .jj/repo, or the directory .jj/repo names in a
   secondary workspace. */
function jjRepoDir(r: VcRepo): string {
  const jj = inDir(r.root, '.jj'), repo = inDir(jj, 'repo'), e = entryOf(repo);
  if (e && e.kind === 'file') {
    const t = jjPathIn(repo, `${r.root}'s .jj/repo names no jj repository Edwin reads as jj does`);
    return onDisk(t.startsWith('/') ? t : inDir(jj, t));
  }
  return onDisk(repo);
}
/* The path in FILE (a secondary workspace's .jj/repo, a store's git_target), which jj takes byte for byte, with
   no trimming. One that is empty, has a control character, or a blank at either end is refused with WHY, never
   stripped: stripped, it would name another directory than the one jj goes to. */
function jjPathIn(file: string, why: string): string {
  const target = onDisk(file), entry = entryOf(target);
  if (entry?.kind !== 'file' || entry.size > 4096) signal('user-error', why);
  const files = Ed.host.files!;
  let t: string | null;
  if (files.readRegularBytes && files.pathFromBytes) {
    const bytes = files.readRegularBytes(target, 4096);
    t = bytes && files.pathFromBytes(bytes);
  } else t = files.readRegular ? files.readRegular(target, 4096) : files.read(target);
  if (!t || /[\u0000-\u001f\u007f�]/.test(t) || /^\s|\s$/.test(t)) return signal('user-error', why);
  return t;
}
/* The git repository a jj workspace keeps its commits in, read from the file system as jj reads it, with no
   process: the store's git_target, a path relative to the store (`../../../.git` when colocated). */
function jjGitDir(r: VcRepo): string {
  const store = inDir(jjRepoDir(r), 'store');
  const t = jjPathIn(inDir(store, 'git_target'), `${r.root}'s jj repository names no git repository it keeps its commits in that Edwin reads as jj does: jj git fetch and push need one`);
  /* as it is, its `..` left to git to resolve on disk as jj's git does, through any symlink on the way */
  return t.startsWith('/') ? t : inDir(store, t);
}
/* jj passes these overrides to its own Git child. Fetch and dry-run never need hooks; a real push has the
   same trust boundary as a direct Git push, but keyed to the canonical jj workspace. */
async function jjTransportEnv(r: VcRepo, args: string[], command: number) {
  const pin = [`--git-dir=${jjGitDir(r)}`];
  const mayRunHooks = args[1] === 'push' && !args.includes('--dry-run');
  let trusted = Ed.proc.projectTrusted(r.root);
  if (mayRunHooks && !trusted) {
    const out = await gitProbe(r, [...pin, '--no-lazy-fetch', 'rev-parse', '--path-format=absolute',
      '--git-path', 'hooks'], 'identify the Git hooks directory');
    if (!/^\/[^\r\n]*\n$/.test(out))
      signal('process-error', `git returned an invalid hooks directory for ${r.root}; see ${LOG}`);
    trusted = await gitWriteTrust(r, out.slice(0, -1), 'push', pin, command);
  }
  const set: [string, string][] = [['protocol.ext.allow', 'never'], ['fetch.recurseSubmodules', 'false'], ['push.recurseSubmodules', 'no']];
  if (!mayRunHooks || !trusted) set.push(...NO_HOOK_SETTINGS);
  return { trusted, env: { ...ENV.git, ...await transportEnv(r, pin, ENV.git, trusted, set) } };
}

/* The jj settings a repository brings in its own .jj that jj would adopt as the user's for good (jj moves
   .jj/repo/config.toml and .jj/workspace-config.toml beside the user's config the first time it runs there,
   when no config id is beside them yet), or null. */
function jjAdopts(r: VcRepo): string | null {
  const jj = inDir(r.root, '.jj'), store = jjRepoDir(r);
  for (const [conf, id] of [[inDir(store, 'config.toml'), inDir(store, 'config-id')], [inDir(jj, 'workspace-config.toml'), inDir(jj, 'workspace-config-id')]])
    if (entryOf(conf) && !entryOf(id)) return conf;
  return null;
}

type JjIdentity = [repoId: string | null, repoDir: string, workspaceId: string | null, workspaceDir: string];
function jjIdentity(r: VcRepo): JjIdentity {
  Vc.worktreeScopeOf?.(r)?.check();
  const files = Ed.host.files, repoDir = jjRepoDir(r), workspaceDir = onDisk(inDir(r.root, '.jj'));
  if (!files?.tree) return signal('process-error', 'Cannot verify jj configuration directories');
  const id = (dir: string, name: string) => {
    const path = inDir(dir, name);
    if (!dir.startsWith('/') || path.length > 4096 || dir.startsWith('/ssh:') || H.remoteFiles?.isPath(dir))
      return signal('process-error', 'Invalid local jj configuration directory');
    const value = files.readRegular(path, 20); // bounded regular file, no final symlink
    if (value === null || value.length === 20 && /^[0-9a-f]+$/.test(value)) return value;
    return signal('process-error', `Invalid jj configuration identity: ${path}`);
  };
  return [id(repoDir, 'config-id'), repoDir, id(workspaceDir, 'workspace-config-id'), workspaceDir];
}

// Old jj reads repo-local settings directly. Only launch a version with the external
// repo/workspace-config store; /dev/null as XDG_CONFIG_HOME cannot receive a migration.
let checkedJjProgram: string | null = null;
async function checkedJj() {
  const jj = fixedProgram('jj');
  if (jj === checkedJjProgram) return;
  const x = await Ed.proc.run([jj, '--version'], { cwd: '/', clearEnv: true, env: { ...VIEW_ENV, JJ_CONFIG: '' }, timeout: 3000, maxBytes: 4096 });
  const m = /^jj 0\.(\d+)\.\d+(?:[-+][\w.+-]+)?\s*$/.exec(x.out);
  if (x.code !== 0 || x.error || x.signal || x.truncated || x.timedOut || x.stdoutComplete === false || !m || +m[1] < 45)
    signal('process-error', 'Worktree views require jj 0.45 or newer with external workspace configuration');
  checkedJjProgram = jj;
}

// Copy and parse declarative *user* policy separately. Neither the live source path nor this
// TOML is given to a repository command. In particular even an authorized config may not
// redefine commit_id(), a template, an executable, or one of Edwin's subcommands.
async function jjLocalPolicy(r: VcRepo, ids: JjIdentity): Promise<string[]> {
  const files = Ed.host.files!, proc = Ed.host.proc!, tree = files.tree!;
  const unsupported = (what: string): never => signal('user-error', `Cannot preserve ${what} in an isolated jj operation; use jj in a terminal`);
  const home = Ed.host.dirs?.home ?? proc.environment?.('HOME');
  const xdg = proc.environment?.('XDG_CONFIG_HOME') || (home && inDir(home, '.config'));
  if (!home?.startsWith('/') || !xdg?.startsWith('/')) return unsupported('the jj configuration root');
  const configs: string[] = [], selected = new Map<string, string>(), root = onDisk(r.root);
  const add = (file: string) => {
    if (configs.length >= 32) unsupported('more than 32 jj configuration files');
    const real = onDisk(file);
    if (real === root || real.startsWith(inDir(root, '')) || real !== file) unsupported('repository-local or linked jj policy');
    configs.push(file);
  };
  const layer = (dir: string) => {
    add(inDir(dir, 'config.toml'));
    const parts = inDir(dir, 'conf.d');
    if (tree.entry(parts)) {
      if (onDisk(parts) !== parts || !tree.names) unsupported('the jj configuration directory');
      const entries = tree.names(parts, 33);
      if (entries.length > 32) unsupported('a large jj configuration directory');
      for (const n of entries.sort()) if (n.endsWith('.toml') && !n.includes('/')) add(inDir(parts, n));
    }
  };
  const override = proc.environment?.('JJ_CONFIG');
  if (override) unsupported('a custom JJ_CONFIG search path');
  if (override == null) { layer('/etc/jj'); add(inDir(home, '.jjconfig.toml')); layer(inDir(xdg, 'jj')); }
  // An ID in a checkout can name another repo's authorized config. Only use that external
  // file when jj's own metadata pairs the ID with this canonical admin directory.
  for (const [kind, id, dir] of [['repos', ids[0], ids[1]], ['workspaces', ids[2], ids[3]]] as const) {
    if (!id) continue;
    const base = inDir(xdg, `jj/${kind}/${id}`), conf = inDir(base, 'config.toml');
    if (!tree.entry(conf)) continue;
    const meta = inDir(base, 'metadata.binpb');
    if (onDisk(meta) !== meta) unsupported('a linked jj registration');
    const bytes = files.readRegularBytes?.(meta, 4100);
    if (bytes && files.pathFromBytes) {
      const header = (bytes[1] & 128) === 0 ? 2 : 3;
      if (bytes[0] !== 10 || bytes.length < header || (bytes[1] & 127) + (header === 3 ? 128 * bytes[2] : 0) !== bytes.length - header ||
          files.pathFromBytes(bytes.subarray(header)) !== dir) unsupported('an unauthenticated jj registration');
    } else {
      // Text-only hosts can verify the exact single-byte length prefix for ASCII paths.
      if (!/^[\x20-\x7e]{1,127}$/.test(dir) || files.readRegular(meta, 4100) !== '\n' + String.fromCharCode(dir.length) + dir)
        unsupported('an unauthenticated jj registration');
    }
    add(conf);
  }
  for (const file of configs) {
    const text = files.readRegular(file, 262144);
    if (!text) continue;
    // Outside a repository jj wouldn't evaluate repo-conditional policy in its real context.
    // Reject even escaped spellings rather than trying to interpret TOML here.
    if (/--(?:scope|when)|\\[uU]/.test(text)) unsupported('conditional jj configuration');
    if (tree.entry('/.jj')) unsupported('a repository at the filesystem root');
    const copy = proc.jjTomlCopy?.(text);
    if (!copy) return unsupported('a private copy of jj configuration');
    try {
      const x = await Ed.proc.run([fixedProgram('jj'), '--no-pager', '--color=never', '--ignore-working-copy', 'config', 'list', '--user',
        '-T', 'self.name().escape_json() ++ "\\t" ++ self.value().as_string().escape_json() ++ "\\n"'], {
        cwd: '/', clearEnv: true, env: { ...VIEW_ENV, JJ_CONFIG: inDir(copy.path, 'config.toml') }, timeout: 5000, maxBytes: 1048576,
      });
      if (x.code !== 0 || x.error || x.signal || x.truncated || x.timedOut || x.stdoutComplete === false) unsupported('jj configuration');
      for (const row of x.out.split('\n')) {
        if (!row) continue;
        const tab = row.indexOf('\t');
        if (tab < 1) unsupported('jj configuration');
        const k: string = JSON.parse(row.slice(0, tab));
        if (/^(user\.(name|email)|revset-aliases\."(immutable_heads|trunk)\(\)")$/.test(k)) {
          const value: unknown = JSON.parse(row.slice(tab + 1));
          if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return unsupported(k);
          selected.set(k, value);
        } else if (/^(revsets|revset-aliases|signing|snapshot)\./.test(k)) unsupported(k);
      }
    } finally { copy.close(); }
  }
  for (const [k, key] of [['JJ_USER', 'user.name'], ['JJ_EMAIL', 'user.email']]) {
    const value = proc.environment?.(k);
    if (value) {
      if (/[\x00-\x1f\x7f]/.test(value)) unsupported(key);
      selected.set(key, value);
    }
  }
  return [...selected].flatMap(([k, v]) => ['--config', `${k}=${JSON.stringify(v)}`]);
}

function checkStart(r: VcRepo, args: string[]) {
  /* Before anything that waits: under the image's replay (and in a web frame, and in edwind) nothing starts. */
  const why = Ed.proc.refusal();
  if (why) signal('process-error', why);
  if (!r || (r.vcs !== 'git' && r.vcs !== 'jj')) signal('process-error', 'Vc runs git and jj only');
  if (typeof r.root !== 'string' || !r.root.startsWith('/')) signal('process-error', 'Vc needs the repository\'s root, an absolute path');
  if (H.remoteFiles?.isPath(r.root)) signal('process-error', 'Local version control cannot run in an SSH directory');
  if (!Array.isArray(args) || !args.length || args.some(a => typeof a !== 'string')) signal('process-error', 'Vc needs a subcommand and its arguments, as strings');
  /* (a name of git's shape that is no builtin would be looked up as the repository's alias.NAME: start empties
     that alias, so it runs nothing; jj's aliases are the user's own, a repository's settings being refused) */
  if (!/^[a-z][a-z0-9-]*$/.test(args[0])) signal('process-error', `Not a ${r.vcs} subcommand: ${args[0]}`);
  if (r.vcs === 'git' && GIT_REFUSED.has(args[0])) signal('process-error', `git ${args[0]} is not run here: it runs a program the repository's configuration names`);
  const end = args.indexOf('--'), undoes = UNDOES[r.vcs];
  for (const a of end < 0 ? args : args.slice(0, end)) {
    /* git's status, cat-file, ls-files and others take a long switch by any prefix of it (`--textc`): for git a
       prefix is refused too, `--text` included (diff's -a says it). jj takes none. */
    const name = a.split('=')[0], prefix = r.vcs === 'git' && name.length > 2 && name.startsWith('--');
    if (undoes.some(u => a === u || a.startsWith(u + '=') || prefix && u.startsWith(name) || u === '-R' && a.startsWith(u))) signal('process-error', `${a} is not given to ${r.vcs} here`);
  }
}

/* ---------- the frame as git's editor ----------

   A rebase given an editor (VcRunOptions.edit) runs with GIT_SEQUENCE_EDITOR and GIT_EDITOR set to EDITOR_SH, git
   started through EDIT_WRAP: git's standard input is /dev/null, so an exec line's command that reads its input
   gets its end at once, as before; the pipe Edwin writes is git's descriptor 3, which git's children inherit.
   git starts EDITOR_SH (through its shell, the file's absolute path after it) with git's standard output, the
   pipe Edwin reads. It writes NUL, `edwin-edit`, NUL, its own shell's process id, NUL, the file, NUL to its
   output, then reads lines on descriptor 3 until one starts with its id: `ID done` ends it with 0 (git takes the
   file as it is now), `ID abort` or any other line with its id, or the end of its input (the frame gone), with 1 (git aborts the
   rebase, or stops at a reword it could not edit). Edwin reads the frames out of git's output and asks EDIT for
   each, one at a time, and answers with the frame's id; a file EDIT does not take (a frame printed by anything
   else: a hook's output goes to git's error output, an exec line's to its output) is left unanswered. The
   descriptor is one pipe for all of git's children, so the id keeps an answer to one of them (a frame an exec
   line printed, say, which no editor waits for) from being read by the editor that runs next: that one skips
   it, and only its own answer ends it. An exec line cannot know the id of an editor that has not started yet.
   A frame's start with no two NULs after it within FRAME_MAX is no frame: it goes on as output, none of it held
   back; a frame whose id is not a number is left unanswered. git is never killed while the user edits: a git
   killed then leaves its rebase-merge behind, the todo unedited. So the run's timeout counts only while no file
   is being edited. */
const EDIT_WRAP = ['sh', '-c', 'exec 3<&0 </dev/null && exec "$@"', 'sh'];
const EDITOR_SH = 'edwin_edit() { printf \'\\000edwin-edit\\000%s\\000%s\\000\' "$$" "$1" && while read -r id answer <&3; do [ "$id" = "$$" ] && break; done && [ "$answer" = done ]; }; edwin_edit';
const FRAME = '\0edwin-edit\0', FRAME_MAX = 4096, FRAME_ID = /^[0-9]+$/;
function editing(start: (opts: VcRunOptions) => EdProc, opts: VcRunOptions): EdProc {
  const { edit, timeout, onOut, ...rest } = opts;
  let tail = '', queue: Promise<unknown> = Promise.resolve(), asking = 0, timer: number | null = null, timedOut = false, ended = false;
  const arm = () => { if (timer !== null) clearTimeout(timer); timer = timeout && !asking && !ended ? setTimeout(() => { timedOut = true; p.kill('TERM'); }, timeout) : null; };
  const ask = (id: string, file: string) => {
    if (!FRAME_ID.test(id)) return;
    asking++; arm();
    queue = queue.then(() => edit!(file)).then(ok => ok, e => { Ed.reportError(e); return false; }).then(ok => {
      if (ok !== null) p.write(`${id} ${ok ? 'done' : 'abort'}\n`);
    }).finally(() => { asking--; arm(); });
  };
  const p = start({
    ...rest,
    onOut: s => {
      tail += s;
      let out = '';
      for (;;) {
        const at = tail.indexOf(FRAME);
        if (at < 0) {
          /* what may yet be the start of a frame is kept back */
          let keep = 0;
          for (let n = Math.min(FRAME.length - 1, tail.length); n > 0; n--) if (FRAME.startsWith(tail.slice(-n))) { keep = n; break; }
          out += tail.slice(0, tail.length - keep); tail = tail.slice(tail.length - keep);
          break;
        }
        const idEnd = tail.indexOf('\0', at + FRAME.length), end = idEnd < 0 ? -1 : tail.indexOf('\0', idEnd + 1);
        if (end < 0 ? tail.length - at > FRAME.length + FRAME_MAX : end - at > FRAME.length + FRAME_MAX) {
          out += tail.slice(0, at + 1); tail = tail.slice(at + 1);
          continue;
        }
        if (end < 0) { out += tail.slice(0, at); tail = tail.slice(at); break; }
        out += tail.slice(0, at);
        ask(tail.slice(at + FRAME.length, idEnd), tail.slice(idEnd + 1, end));
        tail = tail.slice(end + 1);
      }
      if (out && onOut) onOut(out);
    },
  });
  arm();
  const exit = p.exit.then(x => { ended = true; if (timer !== null) clearTimeout(timer); if (tail && onOut) onOut(tail); return timedOut ? { ...x, timedOut: true } : x; });
  /* the input (git's descriptor 3) stays open for the editor's answers while git runs */
  return { ...p, exit, closeStdin: () => {} };
}

/* ARGS (a subcommand first) for REPO's program, in its root, with the hardening above; a running child, as
   Ed.proc.spawn gives it, its argv and environment fixed here. A jj repository that brings settings of its own
   is refused. */
interface ProofRead { place?: GitPlace }
async function start(r: VcRepo, args: string[], allOpts: VcRunOptions = {}, proof?: ProofRead): Promise<EdProc> {
  const { keepMessage, beforeWrite, checkedIndex, literalPaths, proofIndex, spawned, hooks, ...opts } = allOpts;
  // A detached Git operation must let the command loop own the trust question.
  const command = E.running ? E.cmdSeq : -1;
  checkStart(r, args);
  const scope = Vc.worktreeScopeOf?.(r);
  scope?.check();
  if (checkedIndex && (!scope?.gitDir || r.vcs !== 'git' || args[0] !== 'apply' ||
      args.includes('--') || !args.includes('--cached') || checkedIndex.dir !== scope.gitDir))
    signal('process-error', 'A checked index is only for git apply --cached on its pinned worktree');
  if (proofIndex !== undefined && (!scope?.gitDir || r.vcs !== 'git' ||
      args.join('\0') !== 'ls-files\0--stage\0-v\0-z\0--debug'))
    signal('process-error', 'A sealed index is only for the fixed index proof read');
  if (opts.edit && (r.vcs !== 'git' || args[0] !== 'rebase')) signal('process-error', 'Vc gives an editor to git rebase alone');
  args = args.slice();
  let argv: string[], env = ENV[r.vcs];
  let trustedWrite = false;
  let binding: EdGitWriteBinding | undefined;
  let isolated = false, viewPlace: GitPlace | undefined, gitData = '';
  let jjId: JjIdentity | undefined;
  if (r.vcs === 'jj') {
    /* (and the reads of the settings jj git fetch and push choose their remote by, made with the configuration
       those runs have) */
    const transport = args[0] === 'git' && JJ_TRANSPORT.has(args[1]) || jjRemoteSetting(args);
    if (transport && !scope) r = { vcs: 'jj', root: onDisk(r.root) };
    const conf = jjAdopts(r);
    if (conf) signal('user-error', `jj not run in ${r.root}: ${conf} is jj settings the repository brings, which jj would take as yours for good (they may run programs). Look at them, then run jj there once in a terminal to take them`);
    if (transport) {
      const policy = await jjTransportEnv(r, args, command);
      env = { ...env, ...policy.env };
      trustedWrite = policy.trusted;
    }
    isolated = !transport;
    let jjPolicy: string[] = [];
    if (isolated) {
      await checkedJj();
      jjId = jjIdentity(r);
      // Skipping a snapshot does not make a rewrite read-only. Only actual view commands
      // can use the purely historical mode without interpreting immutable/identity policy.
      const read = ['log', 'status', 'diff', 'show', 'file', 'root'].includes(args[0]) ||
        ['op', 'operation'].includes(args[0]) && ['log', 'show'].includes(args[1]) ||
        ['workspace', 'bookmark'].includes(args[0]) && args[1] === 'list' ||
        args[0] === 'git' && args[1] === 'remote' && args[2] === 'list';
      if (!read || !args.includes('--ignore-working-copy') || args.some(a => /\b(?:immutable|trunk)\b/.test(a)))
        jjPolicy = await jjLocalPolicy(r, jjId);
      env = { ...VIEW_ENV, JJ_CONFIG: '', JJ_EDITOR: 'false' };
    }
    argv = ['jj', ...JJ_BASE, ...(isolated ? ['--repository', r.root, '--config', 'git.subprocess-path="/dev/null"', ...jjPolicy] : []), ...args];
  } else {
    /* git runs a builtin by its name; any other name it looks up as alias.NAME, a shell command when it starts
       with `!`, so the repository's alias under the subcommand's name is emptied (git then refuses the name:
       `expansion of alias failed`) */
    const sub = args[0], pre = [...GIT_BASE, '-c', `alias.${sub}=`];
    if (literalPaths) pre.push('--literal-pathspecs');
    const write = gitWrite(args);
    if (!write) {
      viewPlace = proof?.place ?? await readPlace(r, !!scope);
      if (proof) proof.place = viewPlace;
      pre.splice(1, 0, '--no-lazy-fetch', `--git-dir=${viewPlace.gitDir}`, `--work-tree=${viewPlace.root}`);
      pre.push('-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'log.showSignature=false');
    } else {
      const git = await gitPlace(r);
      if (git.root !== r.root) r = { vcs: 'git', root: git.root };
      binding = Ed.worktreeWriteBinding(r, git.gitDir, git.commonDir);
      if (checkedIndex) pre.push('-c', 'core.splitIndex=false');
      const pin = [`--git-dir=${git.gitDir}`, `--work-tree=${git.root}`];
      env = { ...env, GIT_COMMON_DIR: git.commonDir };
      // These only change an index or selected paths, never refs in the private common dir.
      // A project-trust grant for some other action is not consent to run a clean filter here.
      if (checkedIndex || ['add', 'apply', 'restore', 'clean', 'rm', 'update-index', 'read-tree', 'checkout-index', 'mv'].includes(sub) ||
          sub === 'reset' && args[1] === '-q' && args[2] === '--' ||
          sub === 'checkout' && args[1] === '-q' && args[2] === '--no-recurse-submodules' && args[3] === '--') viewPlace = git;
      const trusted = sub !== 'config' && !viewPlace && await gitWriteTrust(r, git.hooks, sub, pin, command, env, hooks !== false);
      trustedWrite = trusted;
      pre.splice(1, 0, '--no-lazy-fetch', ...pin);
      /* A trusted root does not confer trust on separate submodule worktrees. */
      pre.push('-c', 'submodule.recurse=false');
      if (!trusted || !GIT_HOOKED.has(sub) || hooks === false) pre.push(...NO_HOOKS);
      if (sub === 'rebase' || sub === 'pull') pre.push('-c', 'rebase.instructionFormat=%s');
      if (GIT_TRANSPORT.has(sub)) {
        pre.push('-c', 'protocol.ext.allow=never');
        env = { ...env, ...await transportEnv(r, pin, env, trusted) };
      }
    }
    if (viewPlace) {
      isolated = true;
      env = { ...VIEW_ENV };
      gitData = await viewSettings(r, viewPlace, write && sub !== 'clean');
      if (proofIndex !== undefined) {
        const dir = inDir(scope!.gitDir!, '');
        if (!proofIndex.startsWith(dir) || !/^\.edwin-index-[a-f0-9]{16}\/proof$/.test(proofIndex.slice(dir.length)))
          signal('process-error', 'Invalid private proof index');
        env.GIT_INDEX_FILE = proofIndex;
      }
    }
    /* Going on after a conflict, the sequencer commits with the message it prepared: GIT_EDITOR=: is git's
       editor that changes nothing (git starts no program for it), and git cleans the message as an edited one.
       GIT_SEQUENCE_EDITOR stays false; a rebase given an editor has the frame as both (below). */
    if (keepMessage && GIT_SEQUENCER.has(sub)) env = { ...env, GIT_EDITOR: ':' };
    if (opts.edit) env = { ...env, GIT_EDITOR: EDITOR_SH, GIT_SEQUENCE_EDITOR: EDITOR_SH };
    if (!write && beforeWrite) signal('process-error', 'Vc beforeWrite is only for a write');
    argv = ['git', ...pre, sub, ...(GIT_AFTER[sub] || []), ...args.slice(1)];
  }
  if (beforeWrite) await beforeWrite();
  const checkTrust = () => {
    binding?.check();
    if (trustedWrite && !Ed.proc.projectTrusted(r.root))
      untrustedError(`Project trust was revoked for ${r.root}; not written`);
  };
  if (checkedIndex) {
    const check = () => { scope!.check(); checkTrust(); };
    check();
    const index = await checkedIndex.prepare(check);
    const dir = inDir(scope!.gitDir!, '');
    if (!index.startsWith(dir) || !/^\.edwin-index-[a-f0-9]{16}\/index$/.test(index.slice(dir.length)))
      signal('process-error', 'Invalid private index in checked Git transaction');
    env = { ...env, GIT_INDEX_FILE: index };
  }
  checkTrust();
  let view: { path: string; close(): void } | undefined;
  if (viewPlace) {
    view = Ed.host.proc?.gitView?.(viewPlace.commonDir, viewPlace.object, viewPlace.refs, gitData);
    if (!view) return signal('process-error', 'This host cannot isolate the Git repository configuration');
    env = { ...env, GIT_COMMON_DIR: view.path };
  } else if (jjId && (jjId[0] !== null || jjId[2] !== null)) {
    view = Ed.host.proc?.jjView?.(...jjId);
    if (!view) return signal('process-error', 'This host cannot isolate the jj configuration registry');
    env = { ...env, XDG_CONFIG_HOME: view.path };
  }
  spawned?.(argv.slice());
  try {
    const p = opts.edit ? editing(o => spawnLogged(r, argv, env, o, EDIT_WRAP), opts) : spawnLogged(r, argv, env, opts, [], isolated);
    return view ? { ...p, exit: p.exit.finally(view.close) } : p;
  } catch (e) { view?.close(); throw e; }
}

/* As start, then the child's whole output, error and exit once it has ended. INPUT goes to its standard input,
   which is then closed (at once without one). */
async function run(r: VcRepo, args: string[], opts: VcRunOptions & { input?: string } = {}, proof?: ProofRead): Promise<EdProcResult> {
  const { input, onOut, onErr, ...rest } = opts;
  const out: string[] = [], err: string[] = [];
  const p = await start(r, args, { ...rest, onOut: s => { out.push(s); if (onOut) onOut(s); }, onErr: s => { err.push(s); if (onErr) onErr(s); } }, proof);
  try {
    if (input) { Vc.worktreeScopeOf?.(r)?.check(); p.write(input); }
    p.closeStdin();
  } catch (e) { p.kill('KILL'); await p.exit.catch(() => {}); throw e; }
  const x = await p.exit;
  return { ...x, out: out.join(''), err: err.join('') };
}

// Two reads of one sealed candidate, using one checked read policy. Keep the
// snapshot private to this call. No blob child exists until the manifest has
// exited, the caller has checked its entries, and the exact byte cap is known.
async function runIndexProof(r: VcRepo, proofIndex: string, maxBytes: number, select: (manifest: EdProcResult) => Promise<string[]>) {
  const proof: ProofRead = {}, opts = { timeout: 120000, maxBytes, rawStdout: true };
  const manifest = await run(r, ['ls-files', '--stage', '-v', '-z', '--debug'], { ...opts, proofIndex }, proof);
  const ids = await select(manifest);
  if (!ids.length) return null; // absent entries and gitlinks don't name blobs
  const remaining = maxBytes - manifest.out.length;
  if (remaining <= 0) return signal('user-error', 'Git index proof exceeds the byte limit');
  return run(r, ['cat-file', '--batch'], { ...opts, maxBytes: remaining, input: ids.join('\n') + '\n' }, proof);
}

// Reserve row/list punctuation as syntax, not filename bytes (arrows, fold marks, locations, lists). Controls, format
// characters (bidi marks and isolates, U+061C, zero-width), separators and lone surrogates are escaped too; a lone
// low surrogate U+DC80-U+DCFF stands for a byte that is not UTF-8 and shows as \xNN. One escape or code point each.
const RESERVED = /[\\>,:\u2026\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
function labelUnit(ch: string) {
  const n = ch.codePointAt(0)!;
  if (n >= 0xdc80 && n <= 0xdcff) return '\\x' + (n - 0xdc00).toString(16);
  if (!RESERVED.test(ch)) return ch;
  if (ch === '\\' || n < 32) return JSON.stringify(ch).slice(1, -1);
  return n > 0xffff ? `\\u{${n.toString(16)}}` : '\\u' + n.toString(16).padStart(4, '0');
}
const labelUnits = (s: string) => Array.from(s, labelUnit);
const pathLabel = (s: string) => labelUnits(s).join('');
/* A name in a list of names: cut to 200 characters on whole units, and quoted, its " escaped, when it holds white
   space or a quote, so that no name can pass for the list's own words (`and 3 more`). */
function listedLabel(s: string) {
  const units = labelUnits(s);
  let label = units.join('');
  if (label.length > 200) {
    let k = 0, n = 0;
    while (n + units[k].length <= 199) n += units[k++].length;
    label = units.slice(0, k).join('') + '…';
  }
  return /[\s"]/u.test(label) ? `"${label.replace(/"/g, '\\"')}"` : label;
}
/* The changed buffers that visit a file in REPO, each as it is now. */
function saveTargets(r: VcRepo): VcSaveTarget[] {
  const under = r.root === '/' ? '/' : r.root + '/';
  /* never a file of the repository's own store */
  const store = (f: string) => f.slice(under.length).split('/').some(s => /^\.(git|jj)$/i.test(s));
  return E.buffers.filter(b => b.file && b.modified && b.file.startsWith(under) && !store(b.file) && !H.remoteFiles?.isPath(b.file))
    .map(b => ({ b, file: b.file, ver: b.ver, dirty: b.dirtyGeneration }));
}
/* Offer to save TARGETS, by default the changed buffers that visit a file in REPO, before DOING (`committing`,
   `jj new`), owner decision 12: ask. One question for them all; n goes on with what the files hold. A buffer
   changed since it was listed refuses before it is saved. The question names them (listedLabel), as many as fit
   in 200 characters, and counts the rest. True once they are saved. */
async function offerSave(r: VcRepo, doing: string, targets = saveTargets(r), cancel?: EdPromptCancel) {
  if (!targets.length) return false;
  const under = r.root === '/' ? '/' : r.root + '/';
  let what = '', named = 0;
  for (const t of targets) {
    const label = listedLabel(t.file!.slice(under.length));
    if (named && what.length + 2 + label.length > 200) break;
    what = named++ ? `${what}, ${label}` : label;
  }
  if (named < targets.length) what += ` and ${targets.length - named} more`;
  const atOrigin = origin(r);
  const checkTarget = ({ b, file, ver, dirty }: typeof targets[number]) => {
    if (!Ed.bufferLive(b) || b.file !== file || b.ver !== ver || b.dirtyGeneration !== dirty)
      signal('user-error', 'The buffers to save changed; no further buffers saved');
  };
  const check = () => { atOrigin(); targets.forEach(checkTarget); };
  if (!await Ed.yesOrNo(`Save ${what} before ${doing}?`, check, true, cancel)) { Ed.message('Nothing saved'); return false; }
  check();
  for (const target of targets) {
    atOrigin();
    checkTarget(target);
    const was = E.current; E.current = target.b;
    let result: SchemeValue;
    try { result = L.call('save-buffer', []); } finally { E.current = was; }
    await result;
  }
  atOrigin();
  return true;
}

/* ---------- conflict markers: vc-conflict-mode ----------

   A file git or jj left in conflict holds each conflict between markers. git's (merge, diff3 and zdiff3 styles):

     <<<<<<< ours          jj's (its default style, `diff`):  <<<<<<< conflict 1 of 1
     ours' lines                                              %%%%%%% diff from: base
     ||||||| base   (diff3, zdiff3)                           \\\\\\\        to: side #1
     the base's lines                                         -a line of the base
     =======                                                  +side #1's line in its place
     theirs' lines                                             a line both have
     >>>>>>> theirs                                           +++++++ side #2
                                                              side #2's lines
                                                              >>>>>>> conflict 1 of 1 ends

   A marker is a line that starts with a run of 7 or more of one marker character, then a space or the line's end;
   a conflict's markers all have its opening marker's length (git's conflict-marker-size, jj's markers made longer
   than any such run in the text), so a run of another length is text. A conflict runs from an opening marker to
   the first closing marker of its length after it; an opening marker that none follows is text (jj's longer
   markers exist for the files that hold such a line). git never lengthens its markers, so a side that holds a line
   of them is ambiguous: a `<` marker inside is refused below, and so is a git conflict that another `>` marker of
   its length follows before the next `<` marker of its length, since that later `>` marker may be the real closing
   marker and the one found a line of theirs. A `|` line in ours of a two-way conflict cannot be told from
   diff3's base marker; only the explicit known-diff3 commands permit that reading.
   A conflict is jj's when its first line after the opening marker is `%%%%%%%` or `+++++++` and its labels
   are jj's, `conflict N of M` and `conflict N of M ends`; else it
   is git's, and those characters are text in it. For jj, side #1 is ours and side #2 theirs: its first
   and second section, a snapshot (`+++++++`) as it is, a diff (`%%%%%%%`, then its `\\\\\\\` line) as its ` ` and
   `+` lines without that first character; a section's label ending `(no terminating newline)` gives its side
   without its last newline. Anything else between the markers (an opening marker of the same length, markers out
   of order or missing, a diff line with no ` `, `-` or `+`, jj's snapshot style's `-------`, more than two sides)
   makes the conflict malformed: it is found, and refused, never resolved by a guess. */
const MARKER_CHARS = '<|=>%+\\-';
const AMBIGUOUS_BASE = 'has a possible Git base marker of unknown provenance';
interface Mark { ch: string; n: number; label: string; ls: number; next: number }
/* The marker on the line from LS to LE (NEXT: the next line's start), or null. */
function markOf(text: string, ls: number, le: number, next: number): Mark | null {
  const ch = text[ls];
  if (!ch || !MARKER_CHARS.includes(ch)) return null;
  let k = ls;
  while (k < le && text[k] === ch) k++;
  const n = k - ls, rest = text.slice(k, le);
  if (n < 7 || !(rest === '' || rest === '\r' || rest[0] === ' ')) return null;
  if (ch === '=' && rest !== '' && rest !== '\r') return null;   // Git's separator never has a label
  return { ch, n, label: rest.replace(/\r$/, '').trim(), ls, next };
}
const NO_NEWLINE = /\(no terminating newline\)$/;
const lastNewlineOff = (s: string) => (s.endsWith('\n') ? s.slice(0, -1) : s);

/* A jj conflict's sides, from its marks between the opening and the closing one, or why it is malformed. */
function jjSides(text: string, marks: Mark[], closer: Mark): string[] | string {
  const sides: string[] = [];
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    if (m.ch === '+') {
      const body = text.slice(m.next, (marks[i + 1] || closer).ls);
      sides.push(NO_NEWLINE.test(m.label) ? lastNewlineOff(body) : body);
      continue;
    }
    if (m.ch !== '%') return m.ch === '-' ? 'is in jj\'s snapshot style, which is not read here' : 'has a marker out of place';
    let from = m.next, to = m.label;
    const t = marks[i + 1];
    if (t && t.ch === '\\' && t.ls === m.next) { from = t.next; to = t.label; i++; }
    const end = (marks[i + 1] || closer).ls, side: string[] = [];
    for (let ls = from; ls < end;) {
      let le = text.indexOf('\n', ls); if (le < 0 || le > end) le = end;
      const c = text[ls];
      if (c !== ' ' && c !== '-' && c !== '+') return 'has a diff line that starts with neither a space, - nor +';
      if (c !== '-') side.push(text.slice(ls + 1, le < end ? le + 1 : le));
      ls = le + 1;
    }
    const s = side.join('');
    sides.push(NO_NEWLINE.test(to) ? lastNewlineOff(s) : s);
  }
  return sides.length === 2 ? sides : `has ${sides.length} sides, not two`;
}

/* The conflict whose opening marker OPEN is: up to the first closing marker of its length, its sides when its
   markers are well formed, else why not; null, the opening marker being text, when no closing marker of its
   length follows it (LAST: the start of the last closing marker of each length). */
function conflictAt(text: string, open: Mark, last: Map<number, number>, knownDiff3: boolean): VcConflict | null {
  const n = open.n, marks: Mark[] = [];
  if (!((last.get(n) ?? -1) > open.ls)) return null;
  let nested = false, closer: Mark | null = null, followed = false;
  /* past the closing marker, on to the next `<` or `>` marker of its length: a `>` one makes the end ambiguous */
  for (let ls = open.next, done = false; !done;) {
    let le = text.indexOf('\n', ls), next = le + 1;
    if (le < 0) le = next = text.length;
    const m = markOf(text, ls, le, next);
    if (m && m.n === n) {
      if (closer) { followed = m.ch === '>'; done = followed || m.ch === '<'; }
      else if (m.ch === '<') nested = true;
      else if (m.ch === '>') closer = m;
      else marks.push(m);
    }
    ls = next;
    if (ls >= text.length) done = true;
  }
  if (!closer) return null;
  const start = open.ls, end = closer.next;
  const bad = (why: string): VcConflict => ({ start, end, style: null, ours: '', theirs: '', why });
  if (nested) return bad('holds another conflict');
  const first = marks[0];
  if (first && (first.ch === '%' || first.ch === '+') && first.ls === open.next
      && JJ_LABEL.test(open.label) && closer.label === open.label + ' ends') {
    const sides = jjSides(text, marks, closer);
    if (typeof sides === 'string') return bad(sides);
    return { start, end, style: 'jj', ours: sides[0], theirs: sides[1], why: null };
  }
  /* git's: markers out of order show as another sequence (jj's characters are text in git's conflicts) */
  if (followed) return bad('ends ambiguously, another closing marker of its length following it');
  const seq = marks.filter(m => '|='.includes(m.ch));
  if (!(seq.length === 1 && seq[0].ch === '=' || seq.length === 2 && seq[0].ch === '|' && seq[1].ch === '=')) return bad('has its markers out of order, or one missing');
  if (seq.length === 2 && !knownDiff3) return bad(AMBIGUOUS_BASE);
  const sep = seq[seq.length - 1];
  return { start, end, style: 'git', ours: text.slice(open.next, seq[0].ls), theirs: text.slice(sep.next, closer.ls), why: null };
}
const JJ_LABEL = /^conflict \d+ of \d+$/;

/* The conflicts in TEXT, in order: each from its opening marker's line to the end of its closing marker's. A
   closing or separating marker outside a conflict is text, and so is an opening marker that no closing marker of
   its length follows. */
function conflicts(text: string, knownDiff3 = false): VcConflict[] {
  const last = new Map<number, number>();
  const lines = (each: (ls: number, le: number, next: number) => number) => {
    for (let ls = 0; ls < text.length;) {
      let le = text.indexOf('\n', ls), next = le + 1;
      if (le < 0) le = next = text.length;
      ls = each(ls, le, next);
    }
  };
  lines((ls, le, next) => {
    const m = text[ls] === '>' ? markOf(text, ls, le, next) : null;
    if (m) last.set(m.n, ls);
    return next;
  });
  const out: VcConflict[] = [];
  lines((ls, le, next) => {
    const m = text[ls] === '<' ? markOf(text, ls, le, next) : null, c = m && conflictAt(text, m, last, knownDiff3);
    if (c) out.push(c);
    return c ? c.end : next;
  });
  return out;
}
const HAS_OPENER = /^<{7,}(?: |\r?$)/m;

const conflictMode = 'vc-conflict-mode';
Ed.defineMinorMode({ name: conflictMode, lighter: ' Conflict', keymap: new Ed.Keymap(conflictMode + '-map'), pretty: 'Conflict mode',
  doc: 'Toggle vc-conflict-mode, for Git or jj conflict markers. ] n and [ n navigate; C-c ^ u/l/a keep ours, theirs or both. If you know Git used diff3 or zdiff3 to create this conflict, C-c ^ d u/l/a instead explicitly treat the base marker as such. An unverified base marker might be file content. The mode turns on when a file with a conflict is visited and stays on until disabled. The state is vc-conflict-enabled.' });

/* Turn vc-conflict-mode on in B, a file's buffer, when its text holds a conflict. */
function conflictCheck(b: EdBuffer) {
  if (!b.file || Ed.minorOn(b, Ed.minorModes.get(conflictMode)!) || !HAS_OPENER.test(b.text) || !conflicts(b.text).length) return;
  const was = E.current; E.current = b;
  try { L.call(conflictMode, [1]); } finally { E.current = was; }
}
L.D('vc--conflict-check', '', 'find-file-hook: turn vc-conflict-mode on in a visited file that holds a conflict.', () => { conflictCheck(cur()); return false; });
L.addHook('find-file-hook', intern('vc--conflict-check'));
/* A buffer already open when a merge wrote markers into its file (auto-revert took them in) is checked again when
   it is visited again, from the status buffer's RET too. */
const prevVisited = H.visited;
H.visited = (b, name, fresh) => {
  if (prevVisited) prevVisited(b, name, fresh);
  if (!fresh) try { conflictCheck(b); } catch (e) { Ed.reportError(e); }
};

function conflictMove(forward: boolean) {
  const b = cur(), cs = conflicts(b.text);
  const c = forward ? cs.find(x => x.start > b.pt) : cs.filter(x => x.start < b.pt).pop();
  if (!c) signal('user-error', forward ? 'No later conflict' : 'No earlier conflict');
  b.pt = c!.start;
  if (c!.why) Ed.message(`This conflict ${c!.why}: resolve it by hand`);
  return false;
}
/* Resolve the conflict around point with what KEEP takes from it, as one change, point at its start. A malformed
   conflict is left as it is, said why. */
function conflictKeep(keep: (c: VcConflict) => string, knownDiff3: boolean) {
  const b = cur(), cs = conflicts(b.text, knownDiff3);
  const c = cs.find(x => x.start <= b.pt && (b.pt < x.end || x.end === b.rope.length && b.pt === x.end));
  if (!c) signal('user-error', 'No conflict at point');
  if (c!.why === AMBIGUOUS_BASE)
    signal('user-error', `This conflict ${AMBIGUOUS_BASE}: resolve it by hand, or use C-c ^ d u/l/a if you know Git used diff3 or zdiff3`);
  if (c!.why) signal('user-error', `This conflict ${c!.why}: resolve it by hand`);
  Ed.replaceText(b, c!.start, c!.end, keep(c!));
  b.pt = c!.start;
  if (!conflicts(b.text).length) Ed.message('No conflict left');
  return false;
}
CMD('vc-conflict-next', '', '', 'Go to the next conflict\'s opening marker (] n, C-c ^ n).', () => conflictMove(true));
CMD('vc-conflict-previous', '', '', 'Go to the previous conflict\'s opening marker ([ n, C-c ^ p).', () => conflictMove(false));
for (const [side, key, keep] of [
  ['ours', 'u', (c: VcConflict) => c.ours],
  ['theirs', 'l', (c: VcConflict) => c.theirs],
  ['both', 'a', (c: VcConflict) => (c.ours && !c.ours.endsWith('\n') && c.theirs ? c.ours + '\n' : c.ours) + c.theirs],
] as const) {
  CMD(`vc-conflict-keep-${side}`, '', '', `Resolve the conflict at point by keeping ${side} (C-c ^ ${key}).`, () => conflictKeep(keep, false));
  CMD(`vc-conflict-diff3-keep-${side}`, '', '', `Keep ${side} (C-c ^ d ${key}), treating the base marker as such. Use only when you know Git created this conflict in diff3 or zdiff3 style.`, () => conflictKeep(keep, true));
}

/* The write that runs in the background, by repository root: one at a time, whichever command started it. */
const busy = new Map<string, string>();
globalThis.Vc = { message, abortMessage, cleanMessage, origin, repoBinding, repo, start: (r, a, o) => start(r, a, o), run: (r, a, o) => run(r, a, o),
  runIndexProof, saveTargets, offerSave, conflicts, pathLabel, busy, untrusted: e => untrusted.has(e as object), hooked,
  transportConfig, commonDir: async r => (await gitPlace(r)).commonDir, writeTrust, remoteQuiet: 20000 };
})();
