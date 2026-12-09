/* Live completion sources and their read-only minibuffer previews. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E;
type SourceKind = 'buffer' | 'recent-file' | 'project-file' | 'brain-note' | 'brain-task' | 'command';
type Source = { kind: SourceKind; prefix: string; annotation: string; group: number; keys: string[] };
type SourceSpec = [SchemeSym & { name: SourceKind }, string, string];
const isBrain = (kind?: SourceKind) => kind === 'brain-note' || kind === 'brain-task';
type Preview = { buffer: EdBuffer; point: number; start: number };
type PreviewData = Preview | null | Promise<Preview | null>;
type Pick = { label: string; source: Source; exact?: string[] } & (
  | { kind: 'buffer'; buffer: EdBuffer }
  | { kind: 'recent-file' | 'project-file'; file: string; backend?: EdProjectScope['kind'] }
  | { kind: 'brain-note' | 'brain-task'; row: BrainPickerRow }
  | { kind: 'command' }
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

async function readPreviewCandidate(prompt: SchemeValue, history: string, specs: SourceSpec[], jobName: string): Promise<SchemeValue> {
  const owner = E.frame, frame = owner || E.implicit, origin = frame.sel;
  if (!origin) return false;
  const preview = previewWindow(frame, origin), files = Ed.host.files, remote = Ed.hooks.remoteFiles;
  const sources: Source[] = specs.map(([kind, prefix, annotation], group) => ({ kind: kind.name, prefix, annotation, group, keys: [] }));
  const byKind = new Map(sources.map(source => [source.kind, source]));
  const project = byKind.get('project-file'), scope = project && Stack.projectScope(origin.buffer), root = scope?.root;
  const brainSources = sources.filter(source => isBrain(source.kind)), brain = brainSources.length ? globalThis.EdBrainPicker : undefined;
  const buffer = byKind.get('buffer'), recent = byKind.get('recent-file'), command = byKind.get('command');
  let cancelPreview: (() => void) | undefined, projectJob: EdJob<void> | undefined;
  const openFiles = new Map<string, EdBuffer>(), sharedFiles = new Map<string, EdBuffer>();
  const picks = new Map<string, Pick>();
  function add(key: string, pick: Pick) {
    if (picks.has(key)) return;
    picks.set(key, pick);
    pick.source.keys.push(key);
  }
  for (const b of E.buffers) {
    if (recent || project) {
      if (b.file) (b.shared ? sharedFiles : openFiles).set(b.file, b);
      if (b.shared && typeof b.id === 'string') sharedFiles.set(b.id, b);
    }
    if (buffer && !b.name.startsWith(' ')) add(buffer.prefix + b.name, { source: buffer, kind: 'buffer', label: b.name, buffer: b });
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
  function addFile(source: Source, file: string, kind: 'recent-file' | 'project-file', backend?: EdProjectScope['kind']) {
    add(source.prefix + file, { source, kind, label: Stack.displayPath(file), file, backend });
  }
  if (recent) for (const name of Ed.hooks.recentVisits?.(false) ?? []) addFile(recent, name, 'recent-file');
  if (command) for (const name of Ed.commandNames()) add(command.prefix + name, { source: command, kind: 'command', label: name });
  let all: string[] | undefined;
  const sourceOf = (input: string) => sources.find(source => source.prefix && input.startsWith(source.prefix));
  function queryOf(input: string, source: Source | undefined) {
    if (!source) return input;
    const query = input.slice(source.prefix.length);
    // History can recall a Brain choice outside the initial recent results.
    return isBrain(source.kind) ? query.replace(/ \[Brain [^\]]+\]$/, '') : query;
  }
  const complete = (input: string) => {
    const pick = picks.get(input);
    if (pick) return pick.exact ??= [input]; // TAB and history can round-trip the candidate key.
    return sourceOf(input)?.keys ?? (all ??= sources.length === 1 ? sources[0].keys : sources.flatMap(source => source.keys));
  };

  function previewPick(pick: Pick, current: () => boolean): PreviewData {
    switch (pick.kind) {
      case 'buffer': return live(pick.buffer);
      case 'recent-file': case 'project-file': return previewFile(pick.file, pick.label, current, pick.backend);
      case 'brain-note': case 'brain-task': return brain!.preview(pick.row.id).then(text => current() ? textPreview(`*${pick.label}*`, text, 'markdown-mode') : null);
      case 'command': {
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
    if (!active()) return;
    const seen = new Set<string>();
    const fresh = new Map(brainSources.map(source => [source, [] as string[]]));
    for (const rows of [recentBrain, foundBrain]) for (const row of rows) {
      const kind = row.kind === 'note' ? 'brain-note' : row.kind === 'task' ? 'brain-task' : null;
      const source = kind && byKind.get(kind);
      if (!kind || !source || seen.has(row.id)) continue;
      seen.add(row.id);
      // The key, unlike the label, must distinguish equal titles and survive new search results.
      const key = `${source.prefix}${row.title} [Brain ${row.id}]`;
      fresh.get(source)!.push(key);
      if (!picks.has(key)) picks.set(key, { source, kind, label: row.title, row });
    }
    let changed = false;
    for (const [source, next] of fresh) {
      const old = source.keys;
      if (old.length === next.length && old.every((key, i) => key === next[i])) continue;
      const nextKeys = new Set(next);
      for (const key of old) if (!nextKeys.has(key)) picks.delete(key);
      source.keys = next;
      changed = true;
    }
    if (!changed) return;
    refresh();
  }
  function refresh() {
    all = undefined;
    Ed.refreshMini();
  }
  let refreshTimer: number | undefined, nextFile = 0, onDrain: (() => void) | undefined;
  const pendingFiles: string[] = [];
  function flushFiles() {
    if (!project || !scope || !active()) return;
    if (nextFile < pendingFiles.length) {
      const previous = project.keys, deadline = performance.now() + 6;
      project.keys = previous.slice();
      do { addFile(project, pendingFiles[nextFile++], 'project-file', scope.kind); }
      while (nextFile < pendingFiles.length && performance.now() < deadline);
      if (project.keys.length === previous.length) project.keys = previous;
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
    const source = sourceOf(input), query = queryOf(input, source).trim();
    const next = query.length >= 2 && (!source || isBrain(source.kind)) ? query : '';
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
    kind: history, require: true, listOrder: true, incrementalRank: true,
    query: input => picks.has(input) ? '' : queryOf(input, sourceOf(input)),
    label: key => picks.get(key)!.label,
    group: sources.length > 1 ? key => picks.get(key)!.source.group : undefined,
    annotate: key => {
      const pick = picks.get(key)!;
      let why = '';
      switch (pick.kind) {
        case 'buffer': why = Ed.annotateBuffer(pick.label); break;
        case 'recent-file': case 'project-file': {
          const visiting = !!fileBuffer(pick.file, pick.backend);
          why = remote?.isPath(pick.file) ? visiting ? 'SSH (visiting)' : 'SSH' : visiting ? 'visiting' : '';
          break;
        }
        case 'brain-note': case 'brain-task': why = pick.row.annotation; break;
        case 'command': why = Ed.annotateCommand(pick.label); break;
      }
      const category = pick.source.annotation;
      return category ? category + (why ? '  ' + why : '') : why;
    },
    onChange, onSelect,
    onExit: () => {
      clearTimeout(searchTimer);
      discardFiles();
      cancelPreview?.(); projectJob?.cancel();
      Ed.withFrame(frame, preview.clear);
    },
  };
  const text = typeof prompt === 'string' ? prompt : L.apply(L.toFn(prompt), [root ?? false]) as string;
  const answer = Ed.readMini(text, '', complete, opts);
  if (brain && active()) void brain.search().then(rows => {
    if (!active()) return;
    recentBrain = rows;
    Ed.withFrame(frame, publishBrain);
  }, () => {});
  if (project && scope) {
    projectJob = Ed.jobs.start({
      name: jobName,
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
      if (truncated) parts.push(`Showing first ${project.keys.length} files (inventory limit reached)`);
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
  }
  const pick = picks.get(await answer);
  if (!pick) return false;
  const kind = L.intern(pick.kind);
  switch (pick.kind) {
    case 'buffer': return [kind, pick.buffer];
    case 'recent-file': case 'project-file': return [kind, pick.file, pick.backend ?? false];
    case 'brain-note': case 'brain-task': return [kind, pick.row.id];
    case 'command': return [kind, pick.label];
  }
}

Ed.blockingEditorPrimitive('%read-preview-candidate', 'PROMPT HISTORY SOURCES PROJECT-JOB',
  'Read from ordered live SOURCES, a vector of #(kind prefix annotation). PROMPT can be a string or a procedure of the inventory root. Return #(kind value [backend]) or #f.',
  ([prompt, history, sources, job]) => readPreviewCandidate(prompt, history as string, sources as SourceSpec[], job as string));

L.D('%visit-listed-file', 'FILE BACKEND', 'Visit a listed file in the background on its explicit local or served backend.', ([file, backend]: SchemeValue[]) => {
  // Listings already identified regular files. Avoid the synchronous Dired stat
  // and attached-frame path routing; keep visits on the listing's backend.
  if (backend === 'local') return Ed.openLocalFile(file as string, true, undefined, true, undefined, true);
  if (backend !== 'served') return L.signal('user-error', 'Unsupported listed-file backend', backend);
  if (Ed.host.files || Ed.host.asyncFiles) return Ed.sync.visit(file as string, true, true);
  return Ed.visitInBackground(file as string);
});

const openBrainChoice = L.D<SchemeProcedure>('%open-brain-choice', 'ID', 'Open the Brain record ID and return its buffer or #f.',
  () => L.signal('cannot-block', '%open-brain-choice: this caller cannot wait; use a suspending evaluation'));
openBrainChoice.gen = function* ([id]) {
  if (!L.S.canSuspendHere()) return openBrainChoice([]);
  let waiting = true;
  try {
    const prepared = globalThis.EdBrainPicker.prepareOpen(L.S.str(id), () => waiting);
    const show = (yield new L.S.Block(prepared, '%open-brain-choice')) as Awaited<typeof prepared>;
    return show ? show() : false;
  } finally { waiting = false; }
};
})();
