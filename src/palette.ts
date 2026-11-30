/* One minibuffer, six sources. Preview never calls a visiting or switching command. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E;
const KINDS = ['b', 'r', 'f', 'n', 't', 'c'] as const;
type Kind = typeof KINDS[number];
const KIND_LABEL: Record<Kind, string> = { b: 'Buffer', r: 'Recent file', f: 'Project file', n: 'Note', t: 'Task', c: 'Command' };
const kindOf = (input: string) => input[1] === ':' && Object.hasOwn(KIND_LABEL, input[0]) ? input[0] as Kind : null;
function queryOf(input: string) {
  const kind = kindOf(input);
  if (!kind) return input;
  const query = input.slice(2);
  // History can recall a Brain choice outside the initial recent results.
  return kind === 'n' || kind === 't' ? query.replace(/ \[Brain [^\]]+\]$/, '') : query;
}
const PROJECT_LIMIT = 5000;

type Preview = { buffer: EdBuffer; point: number; start: number };
type PreviewData = Preview | null | Promise<Preview | null>;
type Pick = { label: string; exact?: string[] } & (
  | { kind: 'b'; buffer: EdBuffer }
  | { kind: 'r' | 'f'; file: string }
  | { kind: 'n' | 't'; row: BrainPickerRow }
  | { kind: 'c' }
);

/* Hosts without a file-inventory worker can still honor a project root outside CWD. */
async function treeProjectFiles(root: string, files: EdHostFiles, ctx: EdJobContext, publish: (names: string[], count: number) => void) {
  const tree = files.tree!, dirs = [files.truename(root)];
  let count = 0, deadline = performance.now() + 8;
  for (let i = 0; i < dirs.length && count < PROJECT_LIMIT; i++) {
    if (performance.now() >= deadline) {
      const turn = Promise.withResolvers<void>();
      setTimeout(turn.resolve, 0);
      await turn.promise;
      deadline = performance.now() + 8;
    }
    ctx.throwIfCancelled();
    const parent = dirs[i].replace(/[/\\]?$/, '/'), batch: string[] = [];
    let names: string[];
    try { names = tree.names(dirs[i]).sort(); } catch (e) { if (i === 0) throw e; continue; }
    for (const leaf of names) {
      if (leaf.startsWith('.')) continue;
      const path = parent + leaf;
      let entry: EdFileEntry | null;
      try { entry = tree.entry(path); } catch { continue; }
      if (entry?.kind === 'dir' && dirs.length < PROJECT_LIMIT) dirs.push(path);
      else if (entry?.kind === 'file' || (entry?.kind === 'link' && !entry.dir)) {
        batch.push(files.label(path));
        if (++count === PROJECT_LIMIT) break;
      }
    }
    if (batch.length) publish(batch, count);
  }
}

async function servedProjectFiles(root: string | null, ctx: EdJobContext, publish: (names: string[], count: number) => void) {
  const dirs = [root?.replace(/\/+$/, '') || (root ? '/' : null)];
  let count = 0, skippedNames = 0, skippedDirs = 0;
  for (let i = 0; i < dirs.length && count < PROJECT_LIMIT; i++) {
    ctx.throwIfCancelled();
    const dir = dirs[i], prefix = dir?.replace(/\/?$/, '/') ?? '';
    const { error, value } = await Ed.sync.call({ cmd: 'fs-list', args: [dir ? { dir } : {}] });
    ctx.throwIfCancelled();
    if (error || !value || typeof value !== 'object' || !('entries' in value) || !Array.isArray(value.entries)) {
      if (i === 0) throw new L.SchemeError('file-error', `Cannot list project ${dir ?? 'root'}: ${error?.report || error?.condition || 'invalid directory listing'}`, []);
      skippedDirs++;
      continue;
    }
    const batch: string[] = [];
    if ('skippedNames' in value && typeof value.skippedNames === 'number') skippedNames += value.skippedNames;
    for (const e of value.entries) {
      if (!e || typeof e.name !== 'string' || e.name.startsWith('.')) continue;
      const name = prefix + e.name;
      if (e.kind === 'dir' && dirs.length < PROJECT_LIMIT) dirs.push(name);
      else if (e.kind === 'file' || (e.kind === 'link' && !e.dir)) {
        batch.push(name);
        if (++count === PROJECT_LIMIT) break;
      }
    }
    if (batch.length) publish(batch, count);
  }
  return { skippedNames, skippedDirs };
}

const live = (buffer: EdBuffer): Preview => ({ buffer, point: buffer.pt, start: buffer.lastStart || 0 });
function textPreview(name: string, text: string, mode?: string): Preview {
  // A detached, read-only buffer: no buffer-list, editing, visit or save-place hooks.
  const buffer = new Ed.Buffer(name);
  buffer.rope = new globalThis.Rope(text);
  buffer.readOnly = true;
  if (mode) buffer.mode = mode;
  return { buffer, point: 0, start: 0 };
}

function previewWindow(frame: EdFrameState, origin: EdWindow) {
  const originalViews = Ed.windowList().map(w => [w, { start: w.start, _hs: w._hs }] as const);
  const view = new Ed.Window(origin.buffer);
  function clear() {
    if (frame.preview !== view) return;
    Ed.setWindowPreview(null);
    for (const [w, saved] of originalViews) Object.assign(w, saved);
  }
  return {
    clear,
    show({ buffer, point, start }: Preview) {
      view.buffer = buffer; view.pt = point; view.start = start; view._hs = 0;
      Ed.setWindowPreview(view);
    },
  };
}

async function choosePalette(projectOnly: boolean, brain?: typeof globalThis.EdBrainPicker): Promise<Pick | null> {
  const owner = E.frame, frame = owner || E.implicit, origin = frame.sel;
  if (!origin) return null;
  const preview = previewWindow(frame, origin), files = Ed.host.files;
  const remote = Ed.hooks.remoteFiles, root = Stack.projectDirectory(origin.buffer);
  const remoteRoot = remote?.isPath(root) ? root : null;
  let cancelPreview: (() => void) | undefined, projectJob: EdJob<void> | undefined;
  const openFiles = new Map<string, EdBuffer>();
  const picks = new Map<string, Pick>();
  const groups: Record<Kind, string[]> = { b: [], r: [], f: [], n: [], t: [], c: [] };
  function add(key: string, pick: Pick) {
    if (picks.has(key)) return;
    picks.set(key, pick);
    groups[pick.kind].push(key);
  }
  for (const b of E.buffers) {
    if (b.file) openFiles.set(b.file, b);
    if (projectOnly || b.name.startsWith(' ')) continue;
    const name = b.name;
    add(`b:${name}`, { kind: 'b', label: name, buffer: b });
  }
  const fileBuffer = (name: string) => remote?.isPath(name) || !files
    ? openFiles.get(name) : openFiles.get(files.resolve(name)) ?? openFiles.get(name);
  let canonical: Map<string, EdBuffer> | undefined;
  function previewFile(name: string, label: string, current: () => boolean): PreviewData {
    const b = fileBuffer(name);
    if (b) return live(b);
    try {
      if (remote?.isPath(name)) {
        return remote.preview(name, cancel => { if (current()) cancelPreview = cancel; else cancel(); })
          .then(text => current() && text !== null ? textPreview(label, text) : null);
      }
      if (files) {
        // Native previews already resolve paths off-thread. Don't stat or canonicalize on highlight.
        if (!projectOnly || !files.projectFiles) {
          const real = files.truename(name);
          if (!canonical) {
            canonical = new Map();
            for (const [path, buffer] of openFiles) {
              if (!buffer.shared && !remote?.isPath(path)) canonical.set(files.truename(path), buffer);
            }
          }
          const open = canonical.get(real);
          if (open) return live(open);
        }
        return files.preview(name, cancel => { if (current()) cancelPreview = cancel; else cancel(); })
          .then(text => current() && text !== null ? textPreview(label, text) : null);
      }
      const text = Ed.Store.get(name);
      if (text === null && Ed.sync?.started) {
        return Ed.sync.call({ cmd: 'fs-preview', args: [{ path: name }] }).then(({ value }) => {
          const body = value && typeof value === 'object' && 'text' in value ? value.text : null;
          return current() && typeof body === 'string' ? textPreview(label, body) : null;
        });
      }
      return text === null ? null : textPreview(label, text);
    } catch { return null; }
  }
  function addFile(kind: 'r' | 'f', file: string) {
    add(projectOnly ? file : `${kind}:${file}`, { kind, label: Stack.displayPath(file), file });
  }
  if (!projectOnly) {
    for (const name of Ed.hooks.recentVisits?.() ?? []) addFile('r', name);
    for (const name of Ed.commandNames()) add(`c:${name}`, { kind: 'c', label: name });
  }
  let all = projectOnly ? [] : KINDS.flatMap(kind => groups[kind]);
  const complete = (input: string) => {
    const pick = picks.get(input);
    if (pick) return pick.exact ??= [input]; // TAB and history can round-trip the candidate key.
    const kind = projectOnly ? 'f' : kindOf(input);
    return kind ? groups[kind] : all;
  };

  function previewPick(pick: Pick, current: () => boolean): PreviewData {
    switch (pick.kind) {
      case 'b': return live(pick.buffer);
      case 'r': case 'f': return previewFile(pick.file, pick.label, current);
      case 'n': case 't': return brain!.preview(pick.row.id).then(text => current() ? textPreview(`*${pick.label}*`, text, 'markdown-mode') : null);
      case 'c': {
        const command = L.intern(pick.label), fn = L.fnOrNull(command), keys = Ed.whereIs(command);
        const docs = fn && Ed.hooks.loadPrimitiveDocs?.(fn);
        const help = () => textPreview(`*${pick.label}*`, `${pick.label}${keys.length ? `\nKeys: ${keys.join(', ')}` : ''}\n\n${fn?.doc || ''}`, 'special-mode');
        return docs ? docs.then(() => current() ? help() : null) : help();
      }
    }
  }

  let recentBrain: readonly BrainPickerRow[] = [], foundBrain: readonly BrainPickerRow[] = [];
  let typed = '', searchTimer: number | undefined;
  let searchVersion = 0, selectionVersion = 0;
  let selected: string | null = null;
  const active = () => (!owner || E.frames.includes(owner)) && frame.mini?.opts === opts && !frame.mini.done ? frame.mini : null;
  function onSelect(key: string | null) {
    if (key === selected) return;
    selected = key;
    cancelPreview?.(); cancelPreview = undefined;
    const version = ++selectionVersion, pick = key === null ? null : picks.get(key);
    const current = () => selectionVersion === version && !!active();
    let data: PreviewData = null;
    try { if (pick) data = previewPick(pick, current); } catch { /* an unavailable preview doesn't prevent selection */ }
    if (data instanceof Promise) {
      preview.clear();
      void data.then(value => {
        if (!value || !current()) return;
        Ed.withFrame(frame, () => preview.show(value));
        Ed.scheduleRender();
      }, () => {});
    } else if (data) preview.show(data);
    else preview.clear();
  }
  function publishBrain() {
    const m = active();
    if (!brain || !m) return;
    const seen = new Set<string>();
    const fresh: { n: string[]; t: string[] } = { n: [], t: [] };
    for (const rows of [recentBrain, foundBrain]) for (const row of rows) {
      const kind = row.kind === 'note' ? 'n' : row.kind === 'task' ? 't' : null;
      if (!kind || seen.has(row.id)) continue;
      seen.add(row.id);
      // The key, unlike the label, must distinguish equal titles and survive new search results.
      const key = `${kind}:${row.title} [Brain ${row.id}]`;
      fresh[kind].push(key);
      if (!picks.has(key)) picks.set(key, { kind, label: row.title, row });
    }
    let changed = false;
    for (const kind of ['n', 't'] as const) {
      const old = groups[kind], next = fresh[kind];
      if (old.length === next.length && old.every((key, i) => key === next[i])) continue;
      const nextKeys = new Set(next);
      for (const key of old) if (!nextKeys.has(key)) picks.delete(key);
      groups[kind] = next;
      changed = true;
    }
    if (!changed) return;
    refresh();
  }
  function refresh() {
    if (!projectOnly) all = KINDS.flatMap(kind => groups[kind]);
    Ed.refreshMini();
  }
  let refreshTimer: number | undefined;
  const pendingFiles: string[] = [];
  function flushFiles() {
    if (!active() || !pendingFiles.length) return;
    const previous = groups.f;
    groups.f = previous.slice();
    for (const name of pendingFiles) addFile('f', name);
    pendingFiles.length = 0;
    if (groups.f.length === previous.length) groups.f = previous;
    else Ed.withFrame(frame, refresh);
  }
  function discardFiles() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    pendingFiles.length = 0;
  }
  function onChange(input: string) {
    if (!brain) return;
    if (picks.has(input)) { ++searchVersion; clearTimeout(searchTimer); return; }
    const kind = kindOf(input), query = queryOf(input).trim();
    const next = query.length >= 2 && (!kind || kind === 'n' || kind === 't') ? query : '';
    if (next === typed) return;
    typed = next;
    const version = ++searchVersion;
    clearTimeout(searchTimer);
    if (foundBrain.length) { foundBrain = []; publishBrain(); }
    if (!next) return;
    searchTimer = setTimeout(() => {
      if (!active()) return;
      void brain.search(next).then(rows => {
        if (!active() || searchVersion !== version) return;
        foundBrain = rows;
        Ed.withFrame(frame, publishBrain);
      }, () => {});
    }, 120);
  }
  const opts: EdMiniOpts = {
    kind: projectOnly ? 'file' : 'command-palette', require: true, listOrder: true,
    query: input => picks.has(input) ? '' : projectOnly ? input : queryOf(input),
    label: key => picks.get(key)!.label,
    group: projectOnly ? undefined : key => KINDS.indexOf(picks.get(key)!.kind),
    annotate: key => {
      const pick = picks.get(key)!;
      let why = '';
      switch (pick.kind) {
        case 'b': why = Ed.annotateBuffer(pick.label); break;
        case 'r': case 'f': why = remote?.isPath(pick.file) ? (fileBuffer(pick.file) ? 'SSH (visiting)' : 'SSH')
          : fileBuffer(pick.file) ? 'visiting' : ''; break;
        case 'n': case 't': why = pick.row.annotation; break;
        case 'c': why = Ed.annotateCommand(pick.label); break;
      }
      return projectOnly ? why : KIND_LABEL[pick.kind] + (why ? '  ' + why : '');
    },
    onChange, onSelect,
    onExit: () => {
      clearTimeout(searchTimer);
      discardFiles();
      cancelPreview?.(); projectJob?.cancel();
      Ed.withFrame(frame, preview.clear);
    },
  };
  const prompt = projectOnly ? `Find file${root ? ' in ' + Stack.displayPath(root) : ''}: ` : 'Palette (b:/r:/f:/c:/n:/t:) ';
  const answer = Ed.readMini(prompt, '', complete, opts);
  if (brain && active()) void brain.search().then(rows => {
    if (!active()) return;
    recentBrain = rows;
    Ed.withFrame(frame, publishBrain);
  }, () => {});
  projectJob = Ed.jobs.start({
    name: projectOnly ? 'Project files' : 'Palette project files', owner: remoteRoot ?? (files ? files.resolve(root ?? files.cwd) : root),
    kind: remoteRoot || (!files && Ed.sync?.started) ? 'network' : 'work', quiet: true,
  }, async ctx => {
    ctx.onCancel(discardFiles);
    function publish(names: string[], count: number) {
      if (!active() || ctx.cancelled) return;
      ctx.progress({ count, message: 'Files indexed' });
      for (const name of names) pendingFiles.push(name);
      if (refreshTimer !== undefined) return;
      flushFiles();
      refreshTimer = setTimeout(() => { refreshTimer = undefined; flushFiles(); }, 40);
    }
    if (!active()) return;
    let skippedNames = 0, skippedDirs = 0;
    if (remote && remoteRoot) {
      const names = await remote.projectFiles(remoteRoot, ctx.onCancel);
      publish(names, names.length);
    } else if (files?.projectFiles) {
      await files.projectFiles(root, publish, ctx.onCancel);
    } else if (root && files?.tree) {
      await treeProjectFiles(root, files, ctx, publish);
    } else {
      const saved = Stack.projectFiles(root);
      publish(saved, saved.length);
      if (!files && Ed.sync?.started) ({ skippedNames, skippedDirs } = await servedProjectFiles(root, ctx, publish));
    }
    ctx.throwIfCancelled();
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    flushFiles();
    if ((skippedNames || skippedDirs) && active()) Ed.withFrame(frame, () => {
      const parts = [];
      if (skippedNames) parts.push(`${skippedNames} ${skippedNames === 1 ? 'name' : 'names'} that edwind cannot address as UTF-8`);
      if (skippedDirs) parts.push(`${skippedDirs} unreadable ${skippedDirs === 1 ? 'directory' : 'directories'}`);
      const notice = `${skippedDirs ? 'Partial project inventory: skipped' : 'Skipped'} ${parts.join(' and ')}`;
      ctx.progress({ ...projectJob?.progress, message: notice });
      Ed.message(notice); E.miniFlash = ` [${notice}]`; Ed.scheduleRender();
    });
  });
  void projectJob.promise.catch(error => {
    if (active() && projectJob?.state !== 'cancelled' && !L.isQuit(error))
      Ed.withFrame(frame, () => { Ed.reportError(error); Ed.scheduleRender(); });
  });
  return picks.get(await answer)!;
}

L.CMD('project-find-file', async () => {
  const pick = await choosePalette(true);
  if (pick?.kind !== 'f') return L.signal('user-error', 'No project file selected');
  return [pick.file];
}, 'FILE', 'Find a local or SSH project file with live preview (SPC p f).', ([file]: SchemeValue[]) => L.call('find-file', [file, true]));

L.CMD('command-palette', '', '', 'Search buffers (b:), recent files (r:), project files (f:), Brain notes (n:), tasks (t:) and commands (c:).', async () => {
  const brain = globalThis.EdBrainPicker;
  const pick = await choosePalette(false, brain);
  if (!pick) return false;
  switch (pick.kind) {
    case 'b': Ed.setWindowBuffer(pick.buffer); break;
    case 'r': case 'f': await Ed.visitInBackground(pick.file); break;
    case 'n': case 't': {
      const b = await brain!.open(pick.row.id);
      if (b && b !== E.win) Ed.setWindowBuffer(b);
      break;
    }
    case 'c': await L.call('execute-extended-command', [pick.label]); break;
  }
  return false;
});
})();
