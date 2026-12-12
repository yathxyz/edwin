/* Encoding-aware revision snapshots for the side-by-side commands in the normal VC views. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
const { D, intern, signal } = L;
const FILE_LIMIT = 4 << 20, TIMEOUT = 15_000;
type Source = SideDiffRevisionSource;
const fail = (s: string): never => signal('user-error', s);
const stale = (): never => signal('stale-view-stream', 'The issued comparison, file, buffer or window changed');
const shown = (s: string) => s.replace(/[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ch =>
  ch === '\\' || ch.charCodeAt(0) < 32 ? JSON.stringify(ch).slice(1, -1) : '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
const join = (dir: string, name: string) => dir + (dir.endsWith('/') ? '' : '/') + name;
const parent = (p: string) => p === '/' || /^[A-Za-z]:\/$/.test(p) || /^\/\/[^/]+\/[^/]+\/?$/.test(p) ? p : p.slice(0, p.lastIndexOf('/')).replace(/^([A-Za-z]:)$/, '$1/') || '/';
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function localFiles(path?: string) {
  if (path && (/^\/ssh:/.test(path) || Ed.hooks.remoteFiles?.isPath(path))) fail('Remote (/ssh:) revision comparisons are not supported');
  return Ed.host.files || fail('Version-control comparisons require a local desktop filesystem');
}

async function output(repo: VcRepo, args: string[], blob?: string) {
  const r = await Vc.run(repo, args, { timeout: TIMEOUT, maxBytes: FILE_LIMIT, literalPaths: true, rawStdout: !!blob });
  if (r.timedOut) return fail(`${repo.vcs} ${args[0]} timed out`);
  if (r.truncated) return fail(`${repo.vcs} ${args[0]} output exceeds the comparison size limit`);
  if (r.error || r.code !== 0 || r.stdoutComplete === false)
    return fail(`${repo.vcs} ${args[0]}: ${shown(r.error || r.err.trim() || 'incomplete revision data')}`);
  if (!blob) return r.out;
  const bytes = new Uint8Array(r.out.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = r.out.charCodeAt(i);
  const disk = EdFileCodec.decode(bytes);
  if (disk.binary) return fail(`Cannot compare binary file ${shown(blob)}`);
  return disk.text;
}

function fields(s: string): string[] {
  if (!s) return [];
  if (!s.endsWith('\0')) return fail('Malformed version-control output');
  const fields = s.split('\0'); fields.pop(); return fields;
}
function validPath(p: string | undefined): string {
  if (!p || p.length > 4096 || p.includes('\0') || p.split('/').some(x => !x || x === '.' || x === '..' || /^\.(git|jj)$/i.test(x)))
    return fail('Invalid repository file path');
  return p;
}
async function gitIndexEntry(repo: VcRepo, path: string, expected?: string) {
  const listing = fields(await output(repo, ['ls-files', '--stage', '-z', '--', path]));
  const entry = listing.find(s => s.slice(s.indexOf('\t') + 1) === path) ?? '';
  if (expected !== undefined && entry !== expected)
    signal('stale-view-stream', 'The Git index entry changed; refresh status or rerun the comparison');
  return entry;
}
function gitBlob(repo: VcRepo, path: string, mode: string, id: string) {
  if (!/^100\d{3}$/.test(mode) || !oid.test(id)) return fail(`${shown(path)} is not a regular file in Git`);
  return output(repo, ['cat-file', 'blob', id], path);
}
function gitIndexSnapshot(repo: VcRepo, path: string, entry: string) {
  if (!entry) return '';
  const m = /^(\d{6}) ([a-f0-9]+) ([0-3])\t/.exec(entry);
  if (!m) return fail('Malformed Git index entry');
  if (m[3] !== '0') return fail('This file has an unmerged index; use diff-file-conflict');
  return gitBlob(repo, path, m[1], m[2]);
}
async function gitSnapshot(repo: VcRepo, path: string, revision: string) {
  const rev = (await output(repo, ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'])).trim();
  if (!oid.test(rev)) return fail('Malformed Git revision ID');
  const listing = fields(await output(repo, ['ls-tree', '-z', rev, '--', path]));
  const item = listing.find(s => s.slice(s.indexOf('\t') + 1) === path);
  if (!item) return '';
  const m = /^(\d{6}) \S+ ([a-f0-9]+)\t/.exec(item);
  if (!m) return fail('Malformed Git tree entry');
  return gitBlob(repo, path, m[1], m[2]);
}
async function jjSnapshot(repo: VcRepo, path: string, revision: string) {
  const rev = (await output(repo, ['log', '--ignore-working-copy', '-G', `--revision=${revision}`, '-T', 'commit_id ++ "\\n"'])).trim();
  if (!oid.test(rev)) return fail('Choose a single Jujutsu revision for the comparison');
  const commit = `commit_id(${rev})`; // A bookmark named after this full hex ID is not the selected object.
  // JJ strings are not shell strings. Escape each byte that its double-quoted fileset syntax requires.
  const literal = 'root-file:"' + path.replace(/["\\\x00-\x1f\x7f]/g, c => c === '"' || c === '\\' ? '\\' + c : '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0')) + '"';
  const entries = fields(await output(repo, ['file', 'list', '--ignore-working-copy', '-r', commit, '-T', 'concat(file_type, "\\0", path, "\\0")', '--', literal]));
  if (!entries.length) return '';
  if (entries.length !== 2 || entries[1] !== path) return fail('Malformed Jujutsu tree entry');
  if (entries[0] === 'conflict') return fail(`${shown(path)} is conflicted in this Jujutsu revision; choose a resolved revision`);
  if (entries[0] !== 'file') return fail(`${shown(path)} is not a regular file in Jujutsu`);
  return output(repo, ['file', 'show', '--ignore-working-copy', '-r', commit, '-T', '""', '--', literal], path);
}

type Comparison = Source | { kind: 'conflict' };
type DirectKind = 'revision' | 'index' | 'conflict';
type Location = Pick<EdWorktreeContext, 'frame' | 'check'>;
interface Target {
  path: string;
  check(): void;
  publish(ctx: Location, show: (b: EdBuffer, check: () => void) => Promise<EdBuffer[]>): Promise<false>;
}
interface Request {
  repo: VcRepo;
  target?: Target;
  source?: Comparison;
  originalPath?: string;
  verify?: (repo: VcRepo) => Promise<void>;
  direct?: DirectKind;
  checkRoute?(): void;
}
const requests = new WeakMap<SchemeForeign, Request>();
const kill = L.toFn(intern('kill-buffer'));
function requireWindow(win = E.sel) {
  if (win?.dedicated) return signal('dedicated-window', 'Cannot open a worktree comparison from a dedicated window');
}
function target(path: string, selection: SideDiffSelection): Target {
  validPath(path);
  const { spelling, resolved } = selection, win = E.sel;
  const visit = () => Ed.findLocalFile(spelling, true) ?? (resolved !== spelling ? Ed.findLocalFile(resolved, true) : null);
  let live = visit(), version = live?.ver, stamp = live?.disk?.revision, id = live?.id;
  function check() {
    selection.check(); requireWindow(win);
    if (visit() !== live || live && (!Ed.bufferLive(live) || live.id !== id || live.ver !== version ||
        live.disk?.revision !== stamp || live.shared || live.excerpt || live.excerptList || live.restriction)) stale();
    if (Ed.hooks.servedFileId?.(spelling) != null || Ed.hooks.servedFileId?.(resolved) != null)
      fail('Version-control comparisons require a local working buffer, not an edwind file');
  }
  check();
  return { path, check, async publish(ctx, show) {
    const checked = () => { ctx.check(); check(); };
    let rollback: (() => void) | undefined;
    checked();
    try {
      const buffer = await Ed.worktreeFile({ ...selection, check: checked }, FILE_LIMIT, (b, snapshot) => {
        if (live || b.file !== resolved || b.rope !== snapshot.rope || !b.disk?.revision || b.disk.revision !== snapshot.diskRevision || b.modified)
          return stale(); // A file-visit hook has already changed or taken ownership of it.
        const name = b.name, ver = b.ver, receipt = b.disk.revision;
        rollback = () => {
          if (Ed.bufferLive(b) && b !== E.current && b.file === resolved && b.name === name && b.ver === ver &&
              b.disk?.revision === receipt && !b.modified && !b.shared && !Ed.allWindows().some(w => w.buffer === b || w.prev.includes(b)))
            kill([b]);
        };
        live = b; version = b.ver; stamp = receipt; id = b.id;
      });
      await Ed.withCommandFrame(ctx.frame, () => {
        checked();
        if (live !== buffer) return stale();
        if (buffer.fileFormat?.binary || buffer.rope.indexOf('\0') >= 0) return fail(`Cannot compare binary file ${shown(path)}`);
        return show(buffer, checked);
      });
      return false;
    } catch (e) { rollback?.(); throw e; }
  } };
}
function issue(repo: VcRepo, path: string, source: Comparison, selection: SideDiffSelection, originalPath = path, verify?: Request['verify']) {
  const origin = Ed.captureCompareOrigin(repo.vcs);
  requests.set(origin, { repo, target: target(path, selection), source, originalPath: validPath(originalPath), verify });
  return origin;
}

// An explicit path chooses a file, never the repository. Refuse an intervening
// checkout and pin the regular leaf + parent before a revision prompt or VCS I/O.
function directFile(rootPath: string, repository: boolean, name: SchemeValue, listed?: EdListedFile) {
  if (typeof name !== 'string' || !name || name.length > 4096 || name.includes('\0')) return fail('Invalid comparison file');
  const fs = localFiles(name), tree = fs.tree ?? fail('A checked local file tree is required');
  const spelling = fs.resolve(name), dir = parent(spelling), realDir = fs.truename(dir);
  const resolved = join(realDir, spelling.slice(spelling.lastIndexOf('/') + 1)), prefix = join(rootPath, '');
  const containing = Vc.repo(realDir);
  if (!resolved.startsWith(prefix) || (repository ? !containing || fs.truename(containing.root) !== rootPath : !!containing))
    return fail(repository ? 'The comparison file is not in the issuing repository' :
      'A standalone conflict file must be outside a repository, in the issuing directory tree');
  const path = validPath(resolved.slice(prefix.length));
  const entry = tree.entry(resolved);
  if (entry?.kind !== 'file' || !entry.revision) return fail(`Cannot visit missing or non-regular working file ${shown(name)}`);
  const root = tree.entry(rootPath)?.revision, parentStamp = tree.entry(realDir)?.revision, revision = entry.revision;
  if (!root || !parentStamp || !tree.checkedListedReads) return fail('Cannot verify the selected working file');
  if (listed && (listed.parentIdentity !== parentStamp || listed.entryRevision !== revision || listed.referent !== revision)) stale();
  const check = () => {
    if (Ed.host.files !== fs || fs.tree !== tree || fs.truename(dir) !== realDir || tree.entry(rootPath)?.revision !== root ||
        tree.entry(realDir)?.revision !== parentStamp || tree.entry(resolved)?.revision !== revision) stale();
  };
  return target(path, { spelling, resolved, root: { path: rootPath, revision: root },
    listed: { parentIdentity: parentStamp, entryRevision: revision, referent: revision }, check });
}
function revisionSource(rev: SchemeValue): Source {
  if (typeof rev !== 'string' || !rev.trim() || rev.length > 4096 || rev.includes('\0')) return fail('No valid comparison revision given');
  return { kind: 'revision', rev: rev.trim() };
}
class LocalConflict {
  readonly frame = Ed.frameContext();
  readonly check = Ed.captureLocalCompareCheck();
  readonly dir: string;
  readonly stamp: string;
  file?: Target;
  spent = false;
  constructor(dir: string, file?: SchemeValue) {
    const fs = localFiles(dir); this.dir = fs.truename(dir);
    this.stamp = fs.tree?.entry(this.dir)?.revision || fail('Cannot verify the issuing directory');
    if (file) this.file = directFile(this.dir, false, file);
  }
  __print() { return '#<local-conflict-origin>'; }
}
D('%worktree-file-comparison', 'KIND FILE REVISION', 'Capture the local file (or its picker origin) and comparison route before suspension.', (args: SchemeValue[]) => {
  const [k, file, revision] = args;
  if (args.length !== 3 || !(k instanceof L.Sym) || k.name !== 'revision' && k.name !== 'index' && k.name !== 'conflict')
    return fail('Invalid file comparison kind');
  const kind = k.name, b = E.current;
  if (b.shared || b.excerpt || b.excerptList || b.restriction || b.directory?.served)
    return fail('Version-control comparisons require a local working buffer, not an edwind file or projection');
  const name = file === false ? b.file : file, fs = localFiles(typeof name === 'string' ? name : undefined);
  const view = Ed.vcViewRepo?.(b), backend = view?.vcs ?? 'auto';
  requireWindow();
  const dir = Ed.compile.directory(b);
  if (dir) localFiles(dir);
  const found = view ?? (dir && Vc.repo(dir));
  if (!found && dir && kind === 'conflict') {
    const origin = new LocalConflict(dir, name);
    return [origin, false, !!origin.file, true];
  }
  if (!found || !fs.tree) return fail('Not in a Git or Jujutsu repository');
  const origin = Ed.captureCompareOrigin(backend);
  const repo = { root: fs.truename(found.root), vcs: found.vcs };
  const marker = join(repo.root, repo.vcs === 'git' ? '.git' : '.jj'), tree = fs.tree;
  const rootStamp = tree.entry(repo.root)?.revision, markerStamp = tree.entry(marker)?.revision;
  if (!rootStamp || !markerStamp) return fail('Cannot verify the issuing repository');
  const request: Request = { repo, direct: kind, target: name ? directFile(repo.root, true, name) : undefined,
    source: kind === 'revision' ? revision === false ? undefined : revisionSource(revision) : { kind },
    checkRoute() {
      if (tree.entry(repo.root)?.revision !== rootStamp || tree.entry(marker)?.revision !== markerStamp) stale();
      if (view) Ed.checkWorktreeRepo(view);
    } };
  requests.set(origin, request);
  return [origin, intern(backend), !!request.target, !!request.source];
});
// Prompt answers fill only previously unbound slots in this exact command.
// Neither a path supplied after admission nor a revision can replace an issued one.
D('%worktree-comparison-answer!', 'ORIGIN REPO FIELD ANSWER', 'Bind one missing file or revision in the original comparison.', (args: SchemeValue[]) => {
  const [origin, handle, field, answer] = args;
  if (args.length !== 4) return fail('Invalid comparison answer');
  const repo = Ed.compareWorktreeRepo(origin, handle), r = requests.get(origin as SchemeForeign);
  if (!r?.direct || r.repo.root !== repo.root || r.repo.vcs !== repo.vcs) return stale();
  r.checkRoute!(); requireWindow();
  if (field === intern('file') && !r.target) {
    const pick = typeof answer === 'string' ? { path: answer, listed: undefined } : Ed.compareListedFile(answer);
    r.target = directFile(repo.root, true, pick.path, pick.listed);
  } else if (field === intern('revision') && r.direct === 'revision' && !r.source && r.target) {
    r.target.check(); r.source = revisionSource(answer);
  } else return stale();
  return false;
});
// A loose file has no repository handle or VCS query. The only possible
// publication is the marker projection from its checked, bounded file visit.
const loose = D<SchemeProcedure>('%worktree-local-conflict!', 'ORIGIN ANSWER', 'Read a sealed local conflict file without opening a repository.',
  () => signal('cannot-block', 'Opening conflict panes needs a suspending editor thread'));
loose.gen = function* (args) {
  if (!L.S.canSuspendHere()) return loose(args) as SchemeValue;
  const [o, answer] = args;
  if (args.length !== 2 || !(o instanceof LocalConflict) || o.spent || (!!o.file !== (answer === false))) return stale();
  let active = true;
  const check = () => {
    o.check(); requireWindow();
    if (!active || localFiles().tree?.entry(o.dir)?.revision !== o.stamp || Vc.repo(o.dir)) stale();
  };
  check(); o.spent = true;
  if (!o.file) {
    const pick = typeof answer === 'string' ? { path: answer, listed: undefined } : Ed.compareListedFile(answer);
    o.file = directFile(o.dir, false, pick.path, pick.listed);
  }
  L.S.threadState!.viewFrame = o.frame;
  try {
    return (yield new L.S.Block(o.file.publish({ frame: o.frame, check }, (b, validate) =>
      EdSideDiff.openConflict(b, shown(b.name), { validate, owner: o.frame })), 'local-conflict')) as SchemeValue;
  } finally { active = false; }
};

// The Scheme stream describes panes, not content to install. Each snapshot
// has a fresh revision, including identical requests issued in the same frame.
let nextRevision = 0;
const panes: EdWorktreeProvider = (ctx, filter) => {
  const r = requests.get(ctx.request as SchemeForeign);
  if (filter !== false || !r?.target || !r.source || r.repo.root !== ctx.repo.root || r.repo.vcs !== ctx.repo.vcs) return stale();
  const { source, target: file } = r, revision = ++nextRevision;
  const conflict = source.kind === 'conflict', roles = (conflict ? ['ours', 'working', 'theirs'] : ['snapshot', 'working']).map(x => intern(x));
  const label = source.kind === 'revision' ? source.label ?? source.rev : source.kind === 'missing' ? source.label : source.kind;
  let at = 0, publishing = false, original = '';
  const { repo } = ctx, path = r.originalPath ?? file.path, { verify } = r;
  let verifySource = verify && (() => verify(repo));
  const check = () => { ctx.check(); r.checkRoute?.(); file.check(); };
  check();
  return {
    async read(limit) {
      if (!at) {
        if (verifySource) await verifySource();
        Ed.withCommandFrame(ctx.frame, check);
        if (source.kind === 'index') {
          if (repo.vcs !== 'git') return fail('Jujutsu has no index; use diff-file-revision');
          const entry = await gitIndexEntry(repo, path, source.entry);
          verifySource = async () => { await gitIndexEntry(repo, path, entry); };
          original = await gitIndexSnapshot(repo, path, entry);
        } else if (source.kind === 'revision') {
          original = await (repo.vcs === 'git' ? gitSnapshot : jjSnapshot)(repo, path, source.rev);
        }
      }
      Ed.withCommandFrame(ctx.frame, check);
      const rows: EdViewRow[] = [];
      while (at < roles.length && rows.length < limit) {
        const role = roles[at++];
        rows.push([role, revision, [intern(source.kind), file.path, role === intern('snapshot') ? label : role.name]]);
      }
      return { rows, done: at === roles.length };
    },
    async publishPanes(plan, stamp, focus) {
      check();
      if (publishing || at !== roles.length || revision !== stamp || !Array.isArray(plan) || plan.length !== roles.length ||
          !roles.every(role => plan.includes(role)) || !plan.includes(focus) ||
          conflict && (!roles.every((role, i) => plan[i] === role) || focus !== intern('working'))) return stale();
      publishing = true;
      // Copy the scalar settings before suspension; never use the mutable Scheme plan across I/O.
      const first = plan[0], selected = plan.indexOf(focus);
      return file.publish({ frame: ctx.frame, check() { ctx.check(); r.checkRoute?.(); } }, (buffer, validate) => {
        if (conflict) return EdSideDiff.openConflict(buffer, shown(buffer.name), { validate, verifySource, owner: ctx.frame });
        const saved = { name: `${shown(file.path)} (${shown(label)})`, text: original }, live = { buffer };
        return EdSideDiff.open(first === intern('snapshot') ? [saved, live] : [live, saved],
          { focus: selected, validate, verifySource, owner: ctx.frame });
      });
    },
    close() { original = ''; },
  };
};
globalThis.EdSideDiffVc = { issue, panes };
})();
