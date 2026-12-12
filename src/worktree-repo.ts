/* Host-side lifetime and identity of a worktree request. A Scheme value never contains a pathname,
   descriptor or process. Directory identity comes from open descriptors (not directory mtimes,
   which change during ordinary work); an administrative pointer must still name that directory. */
(function () {
'use strict';
const { Ed, Vc, L } = globalThis;
interface Directories { users: number; commonDir?: string; revoked?: boolean; valid(): boolean; release(): void }
interface Scope extends VcWorktreeScope { dirs: Directories; forks?: Set<() => void> }
const scopes = new WeakMap<VcRepo, Scope>();
Vc.worktreeScopeOf = r => scopes.get(r);
const join = (a: string, b: string) => b.startsWith('/') ? b : (a === '/' ? a : a + '/') + b;
const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
// The host normalizes '..' lexically. Git follows each preceding symlink first.
function spelling(path: string, directory: (path: string) => string) {
  if (!/(?:^|\/)\.\.(?:\/|$)/.test(path)) return path;
  let at = '/';
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    at = seg === '..' ? parentOf(directory(at)) : join(at, seg);
  }
  return at;
}
function readText(files: EdHostFiles, path: string, limit: number) {
  if (files.readRegularBytes && files.pathFromBytes) {
    const bytes = files.readRegularBytes(path, limit); return bytes && files.pathFromBytes(bytes);
  }
  return files.readRegular(path, limit);
}
interface AdminIO {
  files: EdHostFiles;
  directory(path: string): string;
  pointer(path: string, why: string): string;
  absent(path: string): void;
}
function gitAdmin(path: string, base: string, io: AdminIO) {
  const { files, directory, pointer, absent } = io, tree = files.tree!;
  const e = tree.entry(path), dir = e?.kind === 'dir' || e?.kind === 'link' && (e.dir || tree.entry(files.truename(path))?.kind === 'dir');
  let gitDir: string;
  if (dir) gitDir = directory(path);
  else {
    const why = `Invalid Git worktree pointer: ${path}`;
    const m = /^gitdir: ([^\r\n]+)$/.exec(pointer(path, why).replace(/[\r\n]+$/, ''));
    if (!m) return L.signal('user-error', why);
    gitDir = directory(join(base, m[1]));
  }
  const common = join(gitDir, 'commondir');
  let commonDir = gitDir;
  if (tree.entry(common)) {
    const why = `Invalid Git common directory: ${common}`;
    const target = pointer(common, why).replace(/[\r\n]+$/, '');
    if (!target || /[\r\n]/.test(target)) return L.signal('user-error', why);
    commonDir = directory(join(gitDir, target));
  } else absent(common);
  return { gitDir, commonDir };
}
const stale = (): never => L.signal('stale-view-stream', 'Worktree repository identity changed or was closed');
const issued = (r: VcRepo) => scopes.get(r) ?? stale();
Ed.checkWorktreeRepo = r => issued(r).check();
Ed.worktreeGitDir = r => {
  const s = issued(r); s.check();
  return s.gitDir ?? L.signal('user-error', 'Not an opened Git worktree');
};

// An absorbed submodule has a backlink in its *private admin config*, not merely a
// name under modules/ or a path in the checkout's .gitmodules. Recognize an explicit
// literal declaration there. Do not follow includes or infer a default worktree.
function moduleBacklink(config: string) {
  if (/\\\r?\n/.test(config)) return null; // a continued line is not a new section or key
  let core = false, target: string | undefined;
  for (const line of config.split(/\r?\n/)) {
    if (/^[ \t]*\[/.test(line)) core = /^[ \t]*\[core\][ \t]*(?:[#;].*)?$/i.test(line);
    else if (core && /^[ \t]*worktree(?:[ \t=#;]|$)/i.test(line)) {
      const key = /^[ \t]*worktree[ \t]*=[ \t]*/i.exec(line);
      if (!key || target !== undefined) return null;
      const m = /^(?:"([^"\\]+)"[ \t]*|([^"\\#;]+))(?:[#;]|$)/.exec(line.slice(key[0].length));
      if (!m) return null;
      if (m[1] !== undefined) target = m[1];
      else {
        let end = m[2].length;
        while (end && (m[2][end - 1] === ' ' || m[2][end - 1] === '\t')) --end;
        target = m[2].slice(0, end);
      }
    }
  }
  return target;
}
Ed.worktreeWriteBinding = (r, gitDir, commonDir) => {
  const scope = scopes.get(r), files = Ed.host.files, tree = files?.tree;
  const refuse = (): never => L.signal('user-error', `Cannot verify Git write affiliation for ${r.root}; not written`);
  scope?.check();
  if (!files || !tree || r.vcs !== 'git' || scope && (scope.gitDir !== gitDir || scope.commonDir !== commonDir)) return refuse();
  const directories: { path: string; real: string }[] = [], evidence: { path: string; content: string | null }[] = [];
  const checks: (() => boolean)[] = [];
  const local = (path: string) => {
    if (!path.startsWith('/') || path.length > 4096 || /[\0\r\n]/.test(path) || path.startsWith('/ssh:') || Ed.hooks.remoteFiles?.isPath(path)) refuse();
    return path;
  };
  const observeDir = (path: string) => {
    local(path);
    const known = directories.find(d => d.path === path); if (known) return known.real;
    const real = local(files.truename(path));
    if (tree.entry(real)?.kind !== 'dir' || directories.length >= 32) return refuse();
    directories.push(Object.freeze({ path, real }));
    checks.push(() => files.truename(path) === real && tree.entry(real)?.kind === 'dir');
    return real;
  };
  const directory = (path: string) => observeDir(spelling(local(path), observeDir));
  const observeFile = (path: string, limit: number, absent = false) => {
    local(path);
    const get = () => {
      const e = tree.entry(path);
      if (absent && !e && (!files.entryIdentity || files.entryIdentity(path) === null)) return null;
      if (absent || e?.kind !== 'file' || e.size > limit || files.truename(path) !== path) return refuse();
      const s = readText(files, path, limit);
      return s && !/[\0\uFFFD]/.test(s) ? s : refuse();
    };
    const content = get(), id = absent ? undefined : files.entryIdentity?.(path);
    evidence.push(Object.freeze({ path, content }));
    checks.push(() => get() === content && (id === undefined || files.entryIdentity!(path) === id));
    return content;
  };
  const io: AdminIO = { files, directory, pointer: path => observeFile(path, 4096)!, absent: path => { observeFile(path, 4096, true); } };
  function verify(root: string, depth: number): { gitDir: string; commonDir: string } {
    if (depth > 8 || directory(root) !== root) return refuse();
    const marker = join(root, '.git'), p = gitAdmin(marker, root, io);
    if (p.gitDir === root || p.commonDir === root ||
        depth === 0 && (p.gitDir !== gitDir || p.commonDir !== commonDir)) return refuse();
    if (p.gitDir !== p.commonDir) {
      // The registry belongs to the common directory. A checkout's own commondir
      // (even with its own plausible gitdir backlink) cannot speak for that registry.
      if (parentOf(p.gitDir) !== join(p.commonDir, 'worktrees')) return refuse();
      const back = observeFile(join(p.gitDir, 'gitdir'), 4096)!.replace(/[\r\n]+$/, '');
      const target = join(p.gitDir, back);
      // Compare the parent, NOT the true name of the marker: two different .git
      // symlinks can have the same referent without denoting the same checkout.
      if (!target.endsWith('/.git') || directory(parentOf(target)) !== root) return refuse();
    } else if (p.gitDir !== marker || tree!.entry(marker)?.kind !== 'dir') {
      const sup = root !== '/' && Vc.repo(parentOf(root), 'git');
      if (!sup) return refuse();
      const owner = verify(sup.root, depth + 1);
      if (![owner.gitDir, owner.commonDir].some(d => p.gitDir.startsWith(join(d, 'modules/')))) return refuse();
      const back = moduleBacklink(observeFile(join(p.gitDir, 'config'), 65536)!);
      if (!back || directory(join(p.gitDir, back)) !== root) return refuse();
    }
    return p;
  }
  verify(r.root, 0);
  const check = () => {
    scope?.check();
    if (Ed.host.files !== files || files.tree !== tree || !checks.every(f => f())) refuse();
  };
  check();
  return Object.freeze({ directories: Object.freeze(directories), files: Object.freeze(evidence), check });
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
  const scope: Scope = { cwd, gitDir, commonDir: dirs.commonDir, dirs, children, get closed() { return closed; }, check() {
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
  const resolve = (path: string) => spelling(local(path), p => hold(p).path);
  const pin = (path: string) => hold(resolve(path));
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
      return readText(files, real, 4096);
    };
    const text = read();
    if (!text || /[\0\uFFFD]/.test(text)) return L.signal('user-error', why);
    const identity = files.entryIdentity?.(real);
    checks.push(() => (identity === undefined || files.entryIdentity!(real) === identity) && read() === text);
    return text;
  };
  const io: AdminIO = { files, directory: path => pin(path).path, pointer, absent };
  try {
    const cwd = pin(found.root), root = cwd.path, r: VcRepo = Object.freeze({ vcs: found.vcs, root });
    let gitDir: string | undefined, commonDir: string | undefined;
    if (found.vcs === 'git') ({ gitDir, commonDir } = gitAdmin(join(root, '.git'), root, io));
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
        gitAdmin(resolve(git), git.slice(0, git.lastIndexOf('/')) || '/', io);
      } else absent(marker); // non-Git store
    }
    return issue(r, cwd, gitDir, { users: 0, commonDir, valid, release }, onClose);
  } catch (e) { release(); throw e; }
};
})();
