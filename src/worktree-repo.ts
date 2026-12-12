/* Host-side lifetime and identity of a worktree request. A Scheme value never contains a pathname,
   descriptor or process. Directory identity comes from open descriptors (not directory mtimes,
   which change during ordinary work); an administrative pointer must still name that directory. */
(function () {
'use strict';
const { Ed, Vc, L } = globalThis;
interface Directories { users: number; revoked?: boolean; valid(): boolean; release(): void }
interface Scope extends VcWorktreeScope { dirs: Directories; forks?: Set<() => void> }
const scopes = new WeakMap<VcRepo, Scope>();
Vc.worktreeScopeOf = r => scopes.get(r);
const join = (a: string, b: string) => b.startsWith('/') ? b : (a === '/' ? a : a + '/') + b;
const stale = (): never => L.signal('stale-view-stream', 'Worktree repository identity changed or was closed');
const issued = (r: VcRepo) => scopes.get(r) ?? stale();
Ed.checkWorktreeRepo = r => issued(r).check();
Ed.worktreeGitDir = r => {
  const s = issued(r); s.check();
  return s.gitDir ?? L.signal('user-error', 'Not an opened Git worktree');
};

// A request owns its processes, never the processes of a different opening.
// Independent refreshes can retain the same checked descriptors. A cursor
// fork, by contrast, must stop when its opening is closed.
function issue(r: VcRepo, cwd: EdCheckedCwd, gitDir: string | undefined, dirs: Directories,
               onClose: EdRegisterCancel, parent?: Scope) {
  if (!parent) ++dirs.users;
  const children = new Set<EdProc>();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true; parent?.forks?.delete(close);
    if (scope.forks) for (const stop of scope.forks) stop();
    for (const p of children) p.kill('KILL');
    children.clear();
    if (!parent && !--dirs.users) dirs.release();
  };
  const scope: Scope = { cwd, gitDir, dirs, children, get closed() { return closed; }, check() {
    if (closed) return stale();
    if (parent) parent.check();
    else if (dirs.revoked || !dirs.valid()) { dirs.revoked = true; close(); stale(); }
  } };
  scopes.set(r, scope);
  if (parent) (parent.forks ??= new Set()).add(close);
  try { onClose(close); scope.check(); return r; }
  catch (e) { close(); throw e; }
}
Ed.forkWorktreeRepo = (r, onClose) => {
  const parent = issued(r); if (parent.closed) return stale();
  return issue(Object.freeze({ vcs: r.vcs, root: r.root }), parent.cwd, parent.gitDir, parent.dirs, onClose, parent);
};

Ed.openWorktreeRepo = async (dir, backend, onClose, previous) => {
  const refused = Ed.proc.refusal(); if (refused) return L.signal('process-error', refused);
  const files = Ed.host.files, tree = files?.tree, proc = Ed.host.proc!;
  const remote = (p: string) => p.startsWith('/ssh:') || Ed.hooks.remoteFiles?.isPath(p);
  const old = previous && issued(previous);
  old?.check(); // Refuse the replaced origin before inspecting a directory under its spelling.
  // Use the ordinary discovery rule: requesting jj must not skip an intervening Git repo.
  const found = dir && dir.length <= 4096 && !remote(dir) && Vc.repo(dir, backend === 'git' ? 'git' : undefined);
  if (!found || backend === 'jj' && found.vcs !== 'jj') {
    const kind = backend === 'jj' ? 'jj workspace' : backend === 'git' ? 'git repository' : 'repository';
    return L.signal('user-error', `Not in a ${kind}: ${dir || 'no directory'}`);
  }
  if (!files || !tree || !proc.openCwd) return L.signal('process-error', 'A checked worktree directory is required');
  if (old && previous && found.root === previous.root && found.vcs === previous.vcs)
    return issue(Object.freeze({ vcs: found.vcs, root: found.root }), old.cwd, old.gitDir, old.dirs, onClose);
  const pins: EdCheckedCwd[] = [], checks: (() => boolean)[] = [];
  const dirs = new Map<string, EdCheckedCwd>();
  const release = () => {
    for (const pin of pins) pin.close();
    dirs.clear();
    pins.length = checks.length = 0;
  };
  const valid = () => {
    if (Ed.host.files === files && files.tree === tree && Ed.host.proc === proc && !remote(found.root)) {
      const why = Ed.proc.refusal(); if (why) L.signal('process-error', why);
      try { return pins.every(p => p.valid()) && checks.every(f => f()); }
      catch { /* An unreadable pointer cannot identify the original repository. */ }
    }
    return false;
  };
  const local = (p: string) => {
    if (p.length > 4096 || p.includes('\0') || remote(p)) return L.signal('user-error', 'Invalid local worktree administration path');
    return p;
  };
  const hold = (path: string) => {
    const known = dirs.get(path); if (known) return known;
    if (pins.length >= 32) return L.signal('user-error', 'Too many worktree administration directories');
    const h = proc.openCwd!(local(path)); pins.push(h); local(h.path);
    dirs.set(path, h); dirs.set(h.path, h); return h;
  };
  // The host normalizes '..' lexically. A VCS interprets it after any preceding symlink.
  const spelling = (path: string) => {
    local(path);
    if (!/(?:^|\/)\.\.(?:\/|$)/.test(path)) return path;
    let at = '/';
    for (const seg of path.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { const real = hold(at).path; at = real.slice(0, real.lastIndexOf('/')) || '/'; }
      else at = join(at, seg);
    }
    return at;
  };
  const pin = (path: string) => hold(spelling(path));
  const absent = (p: string) => {
    checks.push(files.entryIdentity ? () => files.entryIdentity!(p) === null : () => tree.entry(p) === null);
  };
  // A file of this kind is a location, not arbitrary editor text. Never read a FIFO, follow a
  // final link unchecked, decode replacement characters, or read an unbounded file to find it.
  const pointer = (path: string, why: string) => {
    const real = local(files.truename(path));
    const read = () => {
      const e = tree.entry(real);
      if (e?.kind !== 'file' || e.size > 4096 || files.truename(path) !== real) return null;
      if (files.readRegularBytes && files.pathFromBytes) {
        const bytes = files.readRegularBytes(real, 4096); return bytes && files.pathFromBytes(bytes);
      }
      return files.readRegular?.(real, 4096) ?? null;
    };
    const text = read();
    if (!text || /[\0\uFFFD]/.test(text)) return L.signal('user-error', why);
    const identity = files.entryIdentity?.(real);
    checks.push(() => (identity === undefined || files.entryIdentity!(real) === identity) && read() === text);
    return text;
  };
  const gitAdmin = (path: string, base: string) => {
    path = spelling(path);
    const e = tree.entry(path);
    const dir = e?.kind === 'dir' || e?.kind === 'link' && (e.dir || tree.entry(files.truename(path))?.kind === 'dir');
    let admin: string;
    if (dir) admin = pin(path).path;
    else {
      const why = `Invalid Git worktree pointer: ${path}`;
      const m = /^gitdir: ([^\r\n]+)$/.exec(pointer(path, why).replace(/[\r\n]+$/, ''));
      if (!m) return L.signal('user-error', why);
      admin = pin(join(base, m[1])).path;
    }
    const common = join(admin, 'commondir');
    if (tree.entry(common)) {
      const why = `Invalid Git common directory: ${common}`;
      const target = pointer(common, why).replace(/[\r\n]+$/, '');
      if (!target || /[\r\n]/.test(target)) return L.signal('user-error', why);
      pin(join(admin, target));
    } else absent(common);
    return admin;
  };
  try {
    const cwd = pin(found.root), root = cwd.path, r: VcRepo = Object.freeze({ vcs: found.vcs, root });
    let gitDir: string | undefined;
    if (found.vcs === 'git') gitDir = gitAdmin(join(root, '.git'), root);
    else {
      const jj = pin(join(root, '.jj')).path, repo = join(jj, 'repo');
      let where = repo;
      if (tree.entry(repo)?.kind === 'file') {
        const why = `${root}'s .jj/repo names no jj repository Edwin reads as jj does`;
        const target = pointer(repo, why);
        if (/[\u0000-\u001f\u007f]/.test(target) || /^\s|\s$/.test(target)) return L.signal('user-error', why);
        where = join(jj, target);
      }
      pin(join(jj, 'working_copy'));
      const store = pin(join(pin(where).path, 'store')).path, marker = join(store, 'git_target');
      if (tree.entry(marker)) {
        const git = join(store, pointer(marker, `Invalid jj Git store: ${marker}`));
        gitAdmin(git, git.slice(0, git.lastIndexOf('/')) || '/');
      } else absent(marker); // non-Git store
    }
    return issue(r, cwd, gitDir, { users: 0, valid, release }, onClose);
  } catch (e) { release(); throw e; }
};
})();
