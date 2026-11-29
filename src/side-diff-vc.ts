/* Revision sources for side-by-side diff. Commands only read Git data; JJ status takes the
   usual working-copy snapshot. Saving a conflict resolution is an ordinary buffer save. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
const { CMD, intern, signal } = L;
const LOG_LIMIT = 20, FILE_LIMIT = 4 << 20, TIMEOUT = 15_000;
type Repo = { tool: 'git' | 'jj'; root: string };
type Source = { kind: 'index' } | { kind: 'revision'; rev: string; label?: string } | { kind: 'missing'; label: string };
type FileRow = { path: string; line: string; source: Source; conflict: boolean; oldPath: string };
type Row = FileRow | { line: string; path?: undefined };
type View = { repo: Repo; kind: 'status' | 'log'; rows: Row[]; refreshing?: boolean };
const views = new WeakMap<EdBuffer, View>();
const index: Source = { kind: 'index' };
const fail = (s: string): never => signal('user-error', s);
const shown = (s: string) => s.replace(/[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ch =>
  ch === '\\' || ch.charCodeAt(0) < 32 ? JSON.stringify(ch).slice(1, -1) : '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
const join = (dir: string, name: string) => dir + (dir.endsWith('/') ? '' : '/') + name;
const parent = (p: string) => p === '/' || /^[A-Za-z]:\/$/.test(p) || /^\/\/[^/]+\/[^/]+\/?$/.test(p) ? p : p.slice(0, p.lastIndexOf('/')).replace(/^([A-Za-z]:)$/, '$1/') || '/';
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const readRev = (rev: string, label?: string): Source => ({ kind: 'revision', rev, label });
const syncText = (s: string) => {
  const text = s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
  return text.includes('\r\n') && !/(^|[^\r])\n/.test(text) ? text.replace(/\r\n/g, '\n') : text;
};
const checkBinary = (text: string, name: string) => {
  if (text.includes('\0')) fail(`Cannot compare binary file ${shown(name)}`);
};

function localFiles(path?: string) {
  if (path && (/^\/ssh:/.test(path) || Ed.hooks.remoteFiles?.isPath(path))) fail('Remote (/ssh:) revision comparisons are not supported');
  return Ed.host.files || fail('Version-control comparisons require a local desktop filesystem');
}

function repository(path?: string): Repo {
  const fs = localFiles(path), tree = fs.tree || fail('Version-control comparisons require a local directory tree');
  if (!Ed.host.runProgram) fail('Version-control programs are unavailable on this host');
  const here = path === undefined ? fs.cwd : fs.resolve(path);
  const entry = tree.entry(here);
  let dir = fs.truename(entry?.kind === 'dir' || entry?.dir ? here : parent(here));
  for (;;) {
    if (tree.entry(join(dir, '.jj'))?.kind === 'dir') return { tool: 'jj', root: dir };
    if (tree.entry(join(dir, '.git'))) return { tool: 'git', root: dir };
    const up = parent(dir);
    if (up === dir) return fail(`No Git or Jujutsu repository at ${shown(here)}`);
    dir = up;
  }
}

async function run(repo: Repo, args: string[], opts: { snapshot?: boolean; binary?: string; absent?: number } = {}): Promise<string | null> {
  const runProgram = Ed.host.runProgram || fail('Version-control programs are unavailable on this host');
  const prefix = repo.tool === 'git'
    ? ['--no-pager', '--no-lazy-fetch', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', repo.root]
    : ['--no-pager', '--quiet', '--color=never', '--config', 'fsmonitor.backend=none', '-R', repo.root, ...(opts.snapshot ? [] : ['--ignore-working-copy'])];
  const r = await runProgram(repo.tool, [...prefix, ...args], null, TIMEOUT);
  if (r.status === 'missing') return fail(`Cannot find ${repo.tool} on PATH`);
  if (r.status === 'timeout') return fail(`${repo.tool} ${args[0]} timed out`);
  if (r.status !== 'exited' || r.code !== 0) {
    if (r.status === 'exited' && r.code !== undefined && r.code === opts.absent) return null;
    return fail(`${repo.tool} ${args[0]}: ${shown(r.error || r.stderr.trim() || r.status)}`);
  }
  if (r.stdoutTruncated) return fail(`${repo.tool} ${args[0]} output exceeds the comparison size limit`);
  if (r.stdoutInvalidUtf8) return fail(opts.binary ? `Cannot compare binary or non-UTF-8 file ${shown(opts.binary)}` : `${repo.tool} returned non-UTF-8 revision data or paths`);
  if (opts.binary) checkBinary(r.stdout, opts.binary);
  return r.stdout;
}
const output = async (repo: Repo, args: string[], opts?: { snapshot?: boolean; binary?: string }) => (await run(repo, args, opts))!;

function fields(s: string): string[] {
  if (!s) return [];
  if (!s.endsWith('\0')) return fail('Malformed version-control output');
  const fields = s.split('\0'); fields.pop(); return fields;
}
function validPath(p: string | undefined): string {
  if (!p || p.includes('\0') || p.split('/').some(x => !x || x === '.' || x === '..')) return fail('Invalid repository file path');
  return p;
}
function fileRow(status: string, path: string, source: Source, conflict = false, oldPath = path): FileRow {
  validPath(path);
  return { path, line: `  ${status} ${oldPath === path ? shown(path) : shown(validPath(oldPath)) + ' → ' + shown(path)}`, source, conflict, oldPath };
}
async function gitHead(repo: Repo) {
  const head = await run(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { absent: 1 });
  if (head === null) return { kind: 'missing', label: 'unborn HEAD' } as const;
  const id = head.trim();
  if (!oid.test(id)) return fail('Malformed Git HEAD');
  return readRev(id, 'HEAD');
}
async function gitStatus(repo: Repo): Promise<Row[]> {
  const [source, status] = await Promise.all([gitHead(repo), output(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])]);
  const rows: FileRow[] = [];
  for (const line of fields(status)) {
    const xy = line.slice(0, 2);
    if (!/^[ MADRCU?!T]{2} $/.test(line.slice(0, 3))) fail('Malformed Git status output');
    rows.push(fileRow(xy, line.slice(3), source, ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(xy)));
  }
  return rows;
}

const JJ_ENTRY = 'concat(status_char, "\\0", source.path(), "\\0", target.path(), "\\0", target.conflict(), "\\0")';
const JJ_LOG = 'concat("\\0", commit_id, "\\0", description.first_line(), "\\0", diff.files().map(|f| concat(f.status_char(), "\\0", f.path(), "\\0")).join(""))';
async function jjStatus(repo: Repo): Promise<Row[]> {
  const changes = fields(await output(repo, ['diff', '--from=first_parent(@)', '--to=@', '-T', JJ_ENTRY], { snapshot: true }));
  const [parentRev, conflicts] = await Promise.all([
    output(repo, ['log', '-G', '-r', 'first_parent(@)', '-T', 'commit_id ++ "\\n"']),
    output(repo, ['file', 'list', '-r', '@', '-T', 'if(conflict, concat(path, "\\0"))']),
  ]);
  const base = parentRev.trim();
  if (!oid.test(base) || changes.length % 4) return fail('Malformed Jujutsu status output');
  const source = readRev(base, 'first parent'), rows: FileRow[] = [], seen = new Set<string>();
  for (let i = 0; i < changes.length; i += 4) {
    const [status, oldPath, path, conflict] = [changes[i], changes[i + 1], changes[i + 2], changes[i + 3]];
    seen.add(path);
    rows.push(fileRow(conflict === 'true' ? 'U' : status, path, source, conflict === 'true', oldPath));
  }
  for (const path of fields(conflicts)) if (!seen.has(path)) rows.push(fileRow('U', path, source, true));
  return rows;
}

// Both commands emit a NUL before each commit, then id/subject and pairs of status/path.
// Git additionally places one newline before the first status of each commit.
function logRows(repo: Repo, text: string): Row[] {
  const items = fields(text), rows: Row[] = [];
  let i = 0, source: Source | undefined;
  while (i < items.length) {
    const status = items[i++];
    if (!status) {
      const id = items[i++], subject = items[i++];
      if (!oid.test(id) || subject === undefined) return fail('Malformed revision log output');
      source = readRev(id, id.slice(0, 12));
      rows.push({ line: `${id.slice(0, 12)}  ${shown(subject || '(no description)')}` });
    } else {
      const code = repo.tool === 'git' ? status.replace(/^\n/, '') : status;
      if (!source || !/^[ACDMRTUXB][0-9]*$/.test(code)) return fail('Malformed revision log output');
      rows.push(fileRow(code, validPath(items[i++]), source));
    }
  }
  return rows;
}
async function revisionLog(repo: Repo) {
  if (repo.tool === 'jj') return logRows(repo, await output(repo, ['log', '-G', '-n', String(LOG_LIMIT), '-r', 'first_ancestors(@) ~ root()', '-T', JJ_LOG]));
  const head = await gitHead(repo);
  return head.kind === 'revision' ? logRows(repo, await output(repo, ['log', '--first-parent', '--diff-merges=first-parent', '--root', `-${LOG_LIMIT}`,
    '--format=%x00%H%x00%s', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-status', '-z', head.rev, '--'])) : [];
}

async function gitSnapshot(repo: Repo, path: string, source: Exclude<Source, { kind: 'missing' }>) {
  let mode: string, id: string;
  if (source.kind === 'index') {
    const listing = fields(await output(repo, ['ls-files', '--stage', '-z', '--', path]));
    const item = listing.find(s => s.slice(s.indexOf('\t') + 1) === path);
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
  return output(repo, ['cat-file', 'blob', id], { binary: path });
}
async function jjSnapshot(repo: Repo, path: string, source: Exclude<Source, { kind: 'missing' }>) {
  if (source.kind === 'index') return fail('Jujutsu has no index; use diff-file-revision');
  const rev = (await output(repo, ['log', '-G', `--revision=${source.rev}`, '-T', 'commit_id ++ "\\n"'])).trim();
  if (!oid.test(rev)) return fail('Choose a single Jujutsu revision for the comparison');
  // JJ strings are not shell strings. Escape each byte that its double-quoted fileset syntax requires.
  const literal = 'root-file:"' + path.replace(/["\\\x00-\x1f\x7f]/g, c => c === '"' || c === '\\' ? '\\' + c : '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0')) + '"';
  const entries = fields(await output(repo, ['file', 'list', '-r', rev, '-T', 'concat(file_type, "\\0", path, "\\0")', '--', literal]));
  if (!entries.length) return '';
  if (entries.length !== 2 || entries[1] !== path) return fail('Malformed Jujutsu tree entry');
  if (entries[0] === 'conflict') return fail(`${shown(path)} is conflicted in this Jujutsu revision; choose a resolved revision`);
  if (entries[0] !== 'file') return fail(`${shown(path)} is not a regular file in Jujutsu`);
  return output(repo, ['file', 'show', '-r', rev, '-T', '""', '--', literal], { binary: path });
}

async function working(path: string) {
  const fs = localFiles(path);
  let disk: string | null;
  try { disk = fs.readRegular(path, FILE_LIMIT); }
  catch (e) {
    const why = e instanceof Error ? e.message : Ed.errorText(e);
    return fail(/not UTF-8/i.test(why) ? `Cannot compare binary or non-UTF-8 file ${shown(path)}` : `Cannot compare ${shown(path)}: ${why}`);
  }
  if (disk !== null) checkBinary(disk, path);
  const b = await Ed.visit(path, false);
  if (!b) return fail(`Cannot visit working file ${shown(path)}`);
  if (b.shared) return fail('Version-control comparisons require a local working buffer, not an edwind file');
  checkBinary(b.text, path);
  return b;
}
function fileInRepo(path: string) {
  const fs = localFiles(path), resolved = fs.resolve(path), repo = repository(resolved);
  const absolute = join(fs.truename(parent(resolved)), resolved.slice(resolved.lastIndexOf('/') + 1));
  const root = join(repo.root, '');
  if (!absolute.startsWith(root)) return fail(`${shown(path)} is not a file in this repository`);
  return { repo, path: validPath(absolute.slice(root.length)) };
}
function workingPath(repo: Repo, path: string) {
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
async function compare(repo: Repo, path: string, source: Source, originalPath = path) {
  const absolute = workingPath(repo, path);
  const original = source.kind === 'missing' ? '' : await (repo.tool === 'git' ? gitSnapshot : jjSnapshot)(repo, originalPath, source);
  const buffer = await working(absolute);
  const label = source.kind === 'index' ? 'index' : source.kind === 'missing' ? source.label : source.label ?? source.rev;
  await EdSideDiff.open([{ name: `${shown(path)} (${shown(label)})`, text: syncText(original) }, { buffer }], { focus: 1 });
  return false;
}

// Conflict parsing is purely text-based: ours and theirs retain every edit outside a marker
// block, and each replacement records the offsets of that entire block in the live result.
const marker = /^([<|=>+%\\-])\1{6,}(?:[ \t][^\r\n]*)?\r?\n?$/;
const jjLabel = /^[<]{7,} conflict \d+ of \d+\r?\n?$/;
const noEnding = / \(no terminating newline\)\r?\n?$/;
const trimEnding = (s: string, mark: string) => noEnding.test(mark) ? s.replace(/\r?\n$/, '') : s;
function parseConflicts(text: string): { conflicts: SideDiffConflict[]; ours: string; theirs: string } {
  const conflicts: SideDiffConflict[] = [], left: string[] = [], right: string[] = [];
  let start = 0, at = 0, copied = 0;
  const readLine = () => { start = at; const next = text.indexOf('\n', at); at = next < 0 ? text.length : next + 1; return text.slice(start, at); };
  const delim = (line: string) => marker.exec(line)?.[1];
  const widthOf = (line: string) => { let i = 1; while (line[i] === line[0]) i++; return i; };
  const broken = () => fail('Unsupported or incomplete text conflict markers (expected two sides)');
  while (at < text.length) {
    const opening = readLine();
    if (delim(opening) !== '<') continue;
    const block = start, width = widthOf(opening), kind = (line: string) => delim(line) && widthOf(line) === width ? line[0] : undefined;
    let ours = '', theirs = '', ended = false;
    if (jjLabel.test(opening)) {
      let section = '', content = '', label = '', sawDeltaLabel = false;
      const sides: string[] = [];
      const finish = () => { if (section === '+' || section === '%') sides.push(trimEnding(content, label)); content = ''; };
      while (at < text.length) {
        const line = readLine(), mark = kind(line);
        if (mark === '>') { finish(); ended = true; break; }
        if (mark === '<') return broken();
        if (mark === '+' || mark === '-' || mark === '%') {
          finish(); section = mark; label = line; sawDeltaLabel = false;
        } else if (mark === '\\' && section === '%' && !content && !sawDeltaLabel) {
          label = line; sawDeltaLabel = true;
        } else if (section === '%') {
          if (line[0] !== '+' && line[0] !== '-' && line[0] !== ' ') return broken();
          if (line[0] !== '-') content += line.slice(1);
        } else if (section) content += line;
        else return broken();
      }
      if (sides.length !== 2) return broken();
      [ours, theirs] = sides;
    } else {
      let section: 'ours' | 'base' | 'theirs' = 'ours';
      while (at < text.length) {
        const line = readLine(), mark = kind(line);
        if (mark === '>') {
          if (section !== 'theirs') return broken();
          ours = trimEnding(ours, opening); theirs = trimEnding(theirs, line);
          ended = true; break;
        }
        if (mark === '<' || (mark === '|' && section !== 'ours') || (mark === '=' && section === 'theirs')) return broken();
        if (mark === '|') section = 'base';
        else if (mark === '=') section = 'theirs';
        else if (section === 'ours') ours += line;
        else if (section === 'theirs') theirs += line;
      }
    }
    if (!ended) return broken();
    conflicts.push({ start: block, end: at, ours, theirs });
    const context = text.slice(copied, block);
    left.push(context, ours); right.push(context, theirs); copied = at;
  }
  const tail = text.slice(copied);
  left.push(tail); right.push(tail);
  return { conflicts, ours: left.join(''), theirs: right.join('') };
}
async function conflict(path: string) {
  const buffer = await working(path);
  if (buffer.rope.length > FILE_LIMIT) return fail('Conflict text exceeds the comparison size limit');
  const { conflicts, ours, theirs } = parseConflicts(buffer.text);
  if (!conflicts.length) return fail('No two-sided text conflict markers in the working buffer');
  await EdSideDiff.open([{ name: `${shown(buffer.name)} (ours)`, text: ours }, { buffer },
    { name: `${shown(buffer.name)} (theirs)`, text: theirs }], { focus: 1, conflicts });
  return false;
}

const viewFor = (b = E.current) => views.get(b) || fail('Not a version-control comparison view');
const rowAt = (b: EdBuffer, v: View) => v.rows[Ed.lineNoB(b, b.pt) - 3];
const fileAt = (b: EdBuffer, v: View) => {
  const row = rowAt(b, v);
  return row?.path ? row : fail('No file on this line');
};
function currentFile() {
  const b = E.current, v = views.get(b);
  if (b.shared) return fail('Version-control comparisons require a local working buffer, not an edwind file');
  const row = v && rowAt(b, v);
  return v && row?.path ? workingPath(v.repo, row.path) : b.file;
}
const repoHere = () => views.get(E.current)?.repo ?? repository((E.current.dired as { dir: string } | undefined)?.dir ?? currentFile() ?? undefined);
const pickFile = async () => currentFile() || await (Ed.hooks.readFileName?.('Compare file: ') ?? Ed.readMini('Compare file: ', ''));
function draw(b: EdBuffer, v: View, rows: Row[]) {
  const previous = rowAt(b, v)?.path;
  const oldLine = Ed.lineNoB(b, b.pt);
  v.rows = rows;
  const help = v.kind === 'log' ? 'd compare revision · g refresh' : v.repo.tool === 'git'
    ? 'd compare HEAD · i compare index · c conflict · l log · g refresh'
    : 'd compare first parent · c conflict · l log · g refresh';
  b.text = `${v.repo.tool === 'git' ? 'Git' : 'Jujutsu'} ${v.kind} · ${shown(v.repo.root)}\n${help}\n${rows.length ? rows.map(r => r.line).join('\n') : '(no entries)'}\n`;
  b.modified = false; Ed.clearUndo(b);
  const old = previous ? rows.findIndex(r => r.path === previous) : -1;
  const firstFile = rows.findIndex(r => r.path !== undefined);
  b.pt = Ed.lineStartB(b, old >= 0 ? old + 3 : oldLine > 2 ? Math.min(oldLine, rows.length + 3) : Math.max(firstFile, 0) + 3);
  Ed.scheduleRender();
}
const load = (v: View) => v.kind === 'log' ? revisionLog(v.repo) : (v.repo.tool === 'git' ? gitStatus(v.repo) : jjStatus(v.repo));
async function show(repo: Repo, kind: View['kind']) {
  const name = `*${repo.tool} ${kind}: ${shown(repo.root)}*`;
  let b = E.buffers.find(b => { const v = views.get(b); return v?.kind === kind && v.repo.root === repo.root && v.repo.tool === repo.tool; });
  const v: View = b ? viewFor(b) : { repo, kind, rows: [] };
  const rows = await load(v);
  if (!b || !E.buffers.includes(b)) {
    b = Ed.getBufferCreate(Ed.getBuffer(name) ? L.call('generate-new-buffer-name', [name]) as string : name);
    views.set(b, v);
    b.mode = `vc-${kind}-mode`; b.readOnly = true; b.evilState = 'motion';
  }
  draw(b, v, rows);
  Ed.setWindowBuffer(b); Ed.scheduleRender();
  return false;
}

CMD('vc-status', '', '&optional DIRECTORY', 'List local Git or Jujutsu changes from the current file or directory.', ([dir]: SchemeValue[]) => show(dir ? repository(String(dir)) : repoHere(), 'status'));
CMD('vc-log', '', '&optional DIRECTORY', 'List recent local Git or Jujutsu revisions and changed file rows.', ([dir]: SchemeValue[]) => show(dir ? repository(String(dir)) : repoHere(), 'log'));
CMD('diff-file-revision', async () => {
  const file = await pickFile(), f = fileInRepo(file);
  return [file, await Ed.readMini('Compare with revision: ', f.repo.tool === 'git' ? 'HEAD' : 'first_parent(@)')];
}, 'FILE REVISION', 'Compare a live local file with its read-only revision.', ([file, rev]: SchemeValue[]) => {
  const f = fileInRepo(String(file)), revision = String(rev).trim();
  if (!revision) return fail('No revision given');
  return compare(f.repo, f.path, readRev(revision));
});
CMD('diff-file-index', async () => [await pickFile()], '&optional FILE', 'Compare a live local file with its read-only Git index entry.', ([file]: SchemeValue[]) => {
  const f = fileInRepo(file ? String(file) : currentFile() || fail('No file to compare'));
  return compare(f.repo, f.path, index);
});
CMD('diff-file-conflict', async () => [await pickFile()], '&optional FILE', 'Open a local conflicted file with ours, the live result, and theirs.', ([file]: SchemeValue[]) => conflict(file ? String(file) : currentFile() || fail('No file to compare')));
CMD('vc-row-diff', '', '', 'Compare the file on this row (or open its three-pane conflict).', () => {
  const v = viewFor(), r = fileAt(E.current, v);
  return r.conflict ? conflict(workingPath(v.repo, r.path)) : compare(v.repo, r.path, r.source, r.oldPath);
});
CMD('vc-row-index', '', '', 'Compare the file on this row with the Git index.', () => {
  const v = viewFor(), r = fileAt(E.current, v);
  return compare(v.repo, r.path, index);
});
CMD('vc-row-conflict', '', '', 'Open a three-pane conflict on this row.', () => {
  const v = viewFor(), r = fileAt(E.current, v);
  return conflict(workingPath(v.repo, r.path));
});
CMD('vc-refresh', '', '', 'Refresh this version-control view.', async () => {
  const b = E.current, v = viewFor(b);
  if (v.refreshing) return false;
  v.refreshing = true;
  try { const rows = await load(v); if (E.buffers.includes(b)) draw(b, v, rows); }
  finally { v.refreshing = false; }
  return false;
});
for (const kind of ['status', 'log']) {
  const mode = `vc-${kind}-mode`;
  Ed.modeParents.set(mode, 'special-mode'); Ed.MODE_NAMES[mode] = kind === 'log' ? 'VC Log' : 'VC Status';
  const map = new Ed.Keymap(mode + '-map');
  L.set(mode + '-map', map); E.aux.set(mode + ':motion', map); E.aux.set(mode + ':normal', map);
  for (const [key, command] of [['d', 'vc-row-diff'], ['RET', 'vc-row-diff'], ['g', 'vc-refresh'], ['q', 'kill-current-buffer']])
    Ed.defineKey(map, key, intern(command));
  if (kind === 'status') for (const [key, command] of [['i', 'vc-row-index'], ['c', 'vc-row-conflict'], ['l', 'vc-log']])
    Ed.defineKey(map, key, intern(command));
}
for (const command of ['vc-status', 'vc-log', 'diff-file-revision', 'diff-file-index', 'diff-file-conflict', 'vc-row-diff', 'vc-row-index', 'vc-row-conflict', 'vc-refresh'])
  L.put(intern(command), 'evil-repeat', intern('abort'));
})();
