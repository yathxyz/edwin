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
type Preview = { buffer: EdBuffer; point: number; start: number };
type PreviewData = Preview | null | Promise<Preview | null>;
type Pick = { label: string; exact?: string[] } & (
  | { kind: 'b'; buffer: EdBuffer }
  | { kind: 'r' | 'f'; file: string; backend?: EdProjectScope['kind'] }
  | { kind: 'n' | 't'; row: BrainPickerRow }
  | { kind: 'c' }
);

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
  const remote = Ed.hooks.remoteFiles, scope = Stack.projectScope(origin.buffer), root = scope.root;
  let cancelPreview: (() => void) | undefined, projectJob: EdJob<void> | undefined;
  const openFiles = new Map<string, EdBuffer>(), sharedFiles = new Map<string, EdBuffer>();
  const picks = new Map<string, Pick>();
  const groups: Record<Kind, string[]> = { b: [], r: [], f: [], n: [], t: [], c: [] };
  function add(key: string, pick: Pick) {
    if (picks.has(key)) return;
    picks.set(key, pick);
    groups[pick.kind].push(key);
  }
  for (const b of E.buffers) {
    if (b.file) (b.shared ? sharedFiles : openFiles).set(b.file, b);
    if (b.shared && typeof b.id === 'string') sharedFiles.set(b.id, b);
    if (projectOnly || b.name.startsWith(' ')) continue;
    const name = b.name;
    add(`b:${name}`, { kind: 'b', label: name, buffer: b });
  }
  function fileBuffer(name: string, backend?: EdProjectScope['kind']) {
    if (backend === 'served') return sharedFiles.get(name);
    const absolute = files && !remote?.isPath(name) ? files.resolve(name) : name;
    return openFiles.get(name) ?? openFiles.get(absolute) ??
      (backend === 'local' || backend === 'browser' ? undefined : sharedFiles.get(name) ?? sharedFiles.get(absolute));
  }
  function previewFile(name: string, label: string, current: () => boolean, backend?: EdProjectScope['kind']): PreviewData {
    const b = fileBuffer(name, backend);
    if (b) return live(b);
    try {
      if (remote?.isPath(name)) {
        return remote.preview(name, cancel => { if (current()) cancelPreview = cancel; else cancel(); })
          .then(text => current() && text !== null ? textPreview(label, text) : null);
      }
      const browser = Ed.host.asyncFiles;
      if (browser && (backend === 'browser' || (backend === undefined && /^\/(?:browser|device)\//.test(name)))) {
        // A preview reads only small files; it never creates or visits a buffer.
        return browser.read(name, 65536).then(saved => {
          if (!current() || !saved) return null;
          const file = EdFileCodec.decode(saved.bytes);
          return file.binary ? null : textPreview(label, file.text);
        }, () => null);
      }
      if (backend === 'served' || (!files && Ed.sync?.started)) {
        return Ed.sync.call({ cmd: 'fs-preview', args: [{ path: name }], frame: owner }).then(({ value }) => {
          const body = value && typeof value === 'object' && 'text' in value ? value.text : null;
          return current() && typeof body === 'string' ? textPreview(label, body) : null;
        });
      }
      if (files) return files.preview(name, cancel => { if (current()) cancelPreview = cancel; else cancel(); })
        .then(text => current() && text !== null ? textPreview(label, text) : null);
      const text = Ed.Store.get(name);
      return text === null ? null : textPreview(label, text.length > 65536 ? text.slice(0, 65536) + '\n…' : text);
    } catch { return null; }
  }
  function addFile(kind: 'r' | 'f', file: string) {
    add(projectOnly ? file : `${kind}:${file}`, { kind, label: Stack.displayPath(file), file, backend: kind === 'f' ? scope.kind : undefined });
  }
  if (!projectOnly) {
    for (const name of Ed.hooks.recentVisits?.(false) ?? []) addFile('r', name);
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
      case 'r': case 'f': return previewFile(pick.file, pick.label, current, pick.backend);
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
  let refreshTimer: number | undefined, nextFile = 0, onDrain: (() => void) | undefined;
  const pendingFiles: string[] = [];
  function flushFiles() {
    if (!active()) return;
    if (nextFile < pendingFiles.length) {
      const previous = groups.f, deadline = performance.now() + 6;
      groups.f = previous.slice();
      do { addFile('f', pendingFiles[nextFile++]); }
      while (nextFile < pendingFiles.length && performance.now() < deadline);
      if (groups.f.length === previous.length) groups.f = previous;
      else Ed.withFrame(frame, refresh);
    }
    if (nextFile < pendingFiles.length) {
      refreshTimer = setTimeout(() => { refreshTimer = undefined; flushFiles(); }, 0);
    } else {
      pendingFiles.length = nextFile = 0;
      onDrain?.(); onDrain = undefined;
    }
  }
  function discardFiles() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    pendingFiles.length = nextFile = 0;
    onDrain?.(); onDrain = undefined;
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
    kind: projectOnly ? 'file' : 'command-palette', require: true, listOrder: true, incrementalRank: true,
    query: input => picks.has(input) ? '' : projectOnly ? input : queryOf(input),
    label: key => picks.get(key)!.label,
    group: projectOnly ? undefined : key => KINDS.indexOf(picks.get(key)!.kind),
    annotate: key => {
      const pick = picks.get(key)!;
      let why = '';
      switch (pick.kind) {
        case 'b': why = Ed.annotateBuffer(pick.label); break;
        case 'r': case 'f': {
          const visiting = !!fileBuffer(pick.file, pick.backend);
          why = remote?.isPath(pick.file) ? visiting ? 'SSH (visiting)' : 'SSH' : visiting ? 'visiting' : '';
          break;
        }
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
    name: projectOnly ? 'Project files' : 'Palette project files',
    owner: scope.kind === 'local' ? files!.resolve(root ?? files!.cwd) : root,
    kind: scope.kind === 'ssh' || scope.kind === 'served' ? 'network' : 'work', quiet: true,
  }, async ctx => {
    ctx.onCancel(discardFiles);
    function publish(names: string[], count: number) {
      if (!active() || ctx.cancelled) return;
      ctx.progress({ count, message: 'Files indexed' });
      for (const name of names) pendingFiles.push(name);
      if (refreshTimer !== undefined) return;
      flushFiles();
      if (refreshTimer === undefined)
        refreshTimer = setTimeout(() => { refreshTimer = undefined; flushFiles(); }, 40);
    }
    if (!active()) return;
    const { truncated, skippedNames, skippedDirs } = await Stack.projectFiles(scope, ctx, publish);
    ctx.throwIfCancelled();
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (pendingFiles.length) {
      const { promise, resolve } = Promise.withResolvers<void>();
      onDrain = resolve;
      flushFiles();
      await promise;
      ctx.throwIfCancelled();
    }
    const m = active();
    if (!m || !(truncated || skippedNames || skippedDirs)) return;
    const parts: string[] = [];
    if (truncated) parts.push(`Showing first ${groups.f.length} files (inventory limit reached)`);
    if (skippedNames) parts.push(`skipped ${skippedNames} non-UTF-8 ${skippedNames === 1 ? 'name' : 'names'}`);
    if (skippedDirs) parts.push(`skipped ${skippedDirs} unreadable ${skippedDirs === 1 ? 'directory' : 'directories'}`);
    const notice = parts.join('; ');
    ctx.progress({ ...projectJob?.progress, message: notice });
    m.status = ` [${notice}]`;
    Ed.scheduleRender();
  });
  void projectJob.promise.catch(error => {
    if (active() && projectJob?.state !== 'cancelled' && !L.isQuit(error))
      Ed.withFrame(frame, () => { Ed.reportError(error); Ed.scheduleRender(); });
  });
  return picks.get(await answer)!;
}

function visitPick(file: string, backend?: string) {
  // Listings already identified regular files. Avoid the synchronous Dired stat
  // and attached-frame path routing; keep visits on the listing's backend.
  if (backend === 'local') return Ed.openLocalFile(file, true, undefined, true, undefined, true);
  if (backend === 'served' && (Ed.host.files || Ed.host.asyncFiles)) return Ed.sync.visit(file, true, true);
  return Ed.visitInBackground(file);
}

L.CMD('project-find-file', async () => {
  const pick = await choosePalette(true);
  if (pick?.kind !== 'f') return L.signal('user-error', 'No project file selected');
  return [pick.file, pick.backend ?? false];
}, 'FILE &optional BACKEND', 'Find a project file with live preview (SPC p f).',
([file, backend]: SchemeValue[]) => visitPick(file as string, typeof backend === 'string' ? backend : undefined));

L.CMD('command-palette', '', '', 'Search buffers (b:), recent files (r:), project files (f:), Brain notes (n:), tasks (t:) and commands (c:).', async () => {
  const brain = globalThis.EdBrainPicker;
  const pick = await choosePalette(false, brain);
  if (!pick) return false;
  switch (pick.kind) {
    case 'b': Ed.setWindowBuffer(pick.buffer); break;
    case 'r': case 'f': await visitPick(pick.file, pick.backend); break;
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
