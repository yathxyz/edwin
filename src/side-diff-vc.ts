/* Encoding-aware revision snapshots for the side-by-side commands in the normal VC views. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
const { CMD, intern, signal } = L;
const FILE_LIMIT = 4 << 20, TIMEOUT = 15_000;
type Source = SideDiffRevisionSource;
const index: Source = { kind: 'index' };
const fail = (s: string): never => signal('user-error', s);
const shown = (s: string) => s.replace(/[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ch =>
  ch === '\\' || ch.charCodeAt(0) < 32 ? JSON.stringify(ch).slice(1, -1) : '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
const join = (dir: string, name: string) => dir + (dir.endsWith('/') ? '' : '/') + name;
const parent = (p: string) => p === '/' || /^[A-Za-z]:\/$/.test(p) || /^\/\/[^/]+\/[^/]+\/?$/.test(p) ? p : p.slice(0, p.lastIndexOf('/')).replace(/^([A-Za-z]:)$/, '$1/') || '/';
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const readRev = (rev: string, label?: string): Source => ({ kind: 'revision', rev, label });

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
  if (!p || p.includes('\0') || p.split('/').some(x => !x || x === '.' || x === '..')) return fail('Invalid repository file path');
  return p;
}
async function gitSnapshot(repo: VcRepo, path: string, source: Exclude<Source, { kind: 'missing' }>) {
  let mode: string, id: string;
  if (source.kind === 'index') {
    const listing = fields(await output(repo, ['ls-files', '--stage', '-z', '--', path]));
    const item = listing.find(s => s.slice(s.indexOf('\t') + 1) === path);
    if (source.entry !== undefined && (item ?? '') !== source.entry) return fail('The Git index entry changed; refresh status');
    if (!item) return '';
    const m = /^(\d{6}) ([a-f0-9]+) ([0-3])\t/.exec(item);
    if (!m) return fail('Malformed Git index entry');
    if (m[3] !== '0') return fail('This file has an unmerged index; use diff-file-conflict');
    [, mode, id] = m;
  } else {
    const rev = (await output(repo, ['rev-parse', '--verify', '--end-of-options', source.rev + '^{commit}'])).trim();
    if (!oid.test(rev)) return fail('Malformed Git revision ID');
    const listing = fields(await output(repo, ['ls-tree', '-z', rev, '--', path]));
    const item = listing.find(s => s.slice(s.indexOf('\t') + 1) === path);
    if (!item) return '';
    const m = /^(\d{6}) \S+ ([a-f0-9]+)\t/.exec(item);
    if (!m) return fail('Malformed Git tree entry');
    [, mode, id] = m;
  }
  if (!/^100\d{3}$/.test(mode) || !oid.test(id)) return fail(`${shown(path)} is not a regular file in Git`);
  return output(repo, ['cat-file', 'blob', id], path);
}
async function jjSnapshot(repo: VcRepo, path: string, source: Exclude<Source, { kind: 'missing' }>) {
  if (source.kind === 'index') return fail('Jujutsu has no index; use diff-file-revision');
  const rev = (await output(repo, ['log', '--ignore-working-copy', '-G', `--revision=${source.rev}`, '-T', 'commit_id ++ "\\n"'])).trim();
  if (!oid.test(rev)) return fail('Choose a single Jujutsu revision for the comparison');
  // JJ strings are not shell strings. Escape each byte that its double-quoted fileset syntax requires.
  const literal = 'root-file:"' + path.replace(/["\\\x00-\x1f\x7f]/g, c => c === '"' || c === '\\' ? '\\' + c : '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0')) + '"';
  const entries = fields(await output(repo, ['file', 'list', '--ignore-working-copy', '-r', rev, '-T', 'concat(file_type, "\\0", path, "\\0")', '--', literal]));
  if (!entries.length) return '';
  if (entries.length !== 2 || entries[1] !== path) return fail('Malformed Jujutsu tree entry');
  if (entries[0] === 'conflict') return fail(`${shown(path)} is conflicted in this Jujutsu revision; choose a resolved revision`);
  if (entries[0] !== 'file') return fail(`${shown(path)} is not a regular file in Jujutsu`);
  return output(repo, ['file', 'show', '--ignore-working-copy', '-r', rev, '-T', '""', '--', literal], path);
}

function working(path: string) {
  localFiles(path);
  if (Ed.hooks.servedFileId?.(path) != null) return fail('Version-control comparisons require a local working buffer, not an edwind file');
  const disk = EdSideDiff.readLocal(path, FILE_LIMIT, 'visit-no-follow');
  if (disk === null) return fail(`Cannot visit missing working file ${shown(path)}`);
  const visited = Ed.findLocalFile(path);
  const b = visited ? Ed.checkedWorktreeBuffer(visited, typeof disk === 'string' ? undefined : disk.diskRevision)
    : Ed.openLocalFile(path, false, () => disk, false, undefined, true);
  if (!b) return fail(`Cannot visit working file ${shown(path)}`);
  if (b.shared) return fail('Version-control comparisons require a local working buffer, not an edwind file');
  if (b.fileFormat?.binary || b.rope.indexOf('\0') >= 0) return fail(`Cannot compare binary file ${shown(path)}`);
  return b;
}
function fileInRepo(path: string) {
  const fs = localFiles(path), resolved = fs.resolve(path);
  const absolute = join(fs.truename(parent(resolved)), resolved.slice(resolved.lastIndexOf('/') + 1));
  const repo = Vc.repo(parent(absolute)) ?? fail(`No Git or Jujutsu repository at ${shown(path)}`);
  const root = join(repo.root, '');
  if (!absolute.startsWith(root)) return fail(`${shown(path)} is not a file in this repository`);
  return { repo, path: validPath(absolute.slice(root.length)) };
}
function workingPath(repo: VcRepo, path: string) {
  validPath(path);
  if (/^(?:[A-Za-z]:\/|\/\/)/.test(repo.root) && path.split('/').some(s =>
    /[\u0000-\u001f<>:"\\|?*]|[. ]$|^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(s)))
    return fail(`Repository path ${shown(path)} cannot be opened on Windows`);
  const tree = localFiles().tree!;
  for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
    const e = tree.entry(join(repo.root, path.slice(0, slash)));
    if (e && e.kind !== 'dir') return fail(`Cannot compare ${shown(path)} through a non-directory or symbolic link`);
  }
  return join(repo.root, path);
}
async function compare(repo: VcRepo, path: string, source: Source, originalPath = path, selection?: SideDiffSelection): Promise<false> {
  const absolute = selection?.spelling ?? workingPath(repo, path);
  const original = source.kind === 'missing' ? '' : await (repo.vcs === 'git' ? gitSnapshot : jjSnapshot)(repo, validPath(originalPath), source);
  selection?.check();
  const buffer = selection ? await Ed.worktreeFile(selection, FILE_LIMIT) : working(absolute);
  if (selection && (buffer.fileFormat?.binary || buffer.rope.indexOf('\0') >= 0)) return fail(`Cannot compare binary file ${shown(path)}`);
  selection?.check();
  const label = source.kind === 'index' ? 'index' : source.kind === 'missing' ? source.label : source.label ?? source.rev;
  await EdSideDiff.open([{ name: `${shown(path)} (${shown(label)})`, text: original }, { buffer }], { focus: 1, validate: selection?.check });
  return false;
}

async function openConflict(path: string, selection?: SideDiffSelection): Promise<false> {
  const buffer = selection ? await Ed.worktreeFile(selection, FILE_LIMIT) : working(path);
  if (selection && (buffer.fileFormat?.binary || buffer.rope.indexOf('\0') >= 0)) return fail(`Cannot compare binary file ${shown(path)}`);
  selection?.check();
  await EdSideDiff.openConflict(buffer, shown(buffer.name), selection?.check);
  return false;
}

function currentFile() {
  if (E.current.shared) return fail('Version-control comparisons require a local working buffer, not an edwind file');
  return E.current.file;
}
const pickFile = async () => currentFile() || await (Ed.hooks.readFileName?.('Compare file: ') ?? Ed.readMini('Compare file: ', ''));
CMD('diff-file-revision', async () => {
  const file = await pickFile(), f = fileInRepo(file);
  return [file, await Ed.readMini('Compare with revision: ', f.repo.vcs === 'git' ? 'HEAD' : 'first_parent(@)')];
}, 'FILE REVISION', 'Compare a live local file with its read-only revision.', ([file, rev]: SchemeValue[]) => {
  const f = fileInRepo(String(file)), revision = String(rev).trim();
  if (!revision) return fail('No revision given');
  return compare(f.repo, f.path, readRev(revision));
});
CMD('diff-file-index', async () => [await pickFile()], '&optional FILE', 'Compare a live local file with its read-only Git index entry.', ([file]: SchemeValue[]) => {
  const f = fileInRepo(file ? String(file) : currentFile() || fail('No file to compare'));
  return compare(f.repo, f.path, index);
});
CMD('diff-file-conflict', async () => [await pickFile()], '&optional FILE', 'Open a local conflicted file with ours, the live result, and theirs.', ([file]: SchemeValue[]) => openConflict(file ? String(file) : currentFile() || fail('No file to compare')));
for (const command of ['diff-file-revision', 'diff-file-index', 'diff-file-conflict'])
  L.put(intern(command), 'evil-repeat', intern('abort'));
globalThis.EdSideDiffVc = { compare, conflict: (repo, path, selection) => openConflict(selection?.spelling ?? workingPath(repo, path), selection) };
})();
