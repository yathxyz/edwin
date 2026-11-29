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

function projectFiles(saved: string[], files: EdHostFiles | undefined) {
  const root = L.get('project-root');
  if (typeof root !== 'string' || !root) return files ? Ed.Store.list() : saved;
  if (!files) {
    const prefix = root.replace(/\/?$/, '/');
    return prefix === '/' ? saved : saved.filter(name => name.startsWith(prefix));
  }
  const dir = files.resolve(root), prefix = dir.replace(/\/?$/, '/'), tree = files.tree;
  if (!tree) return Ed.Store.list().filter(name => files.resolve(name).startsWith(prefix));
  // A configured root need not lie within the native host's normal CWD inventory.
  // Stay bounded as that inventory does, and don't descend through directory symlinks.
  const found: string[] = [], dirs = [dir];
  for (let i = 0; i < dirs.length && found.length < PROJECT_LIMIT; i++) {
    const parent = dirs[i].replace(/\/?$/, '/');
    let names: string[];
    try { names = tree.names(dirs[i]).sort(); } catch { continue; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const path = parent + name;
      let entry: EdFileEntry | null;
      try { entry = tree.entry(path); } catch { continue; }
      if (entry?.kind === 'dir') { if (dirs.length < PROJECT_LIMIT) dirs.push(path); }
      else if (entry?.kind === 'file' || (entry?.kind === 'link' && !entry.dir)) {
        found.push(files.label(path));
        if (found.length === PROJECT_LIMIT) break;
      }
    }
  }
  return found;
}

async function servedProjectFiles(current: () => boolean) {
  const root = L.get('project-root');
  const start = typeof root === 'string' && root ? root.replace(/\/+$/, '') || '/' : null;
  const dirs = [start], found: string[] = [];
  for (let i = 0; i < dirs.length && found.length < PROJECT_LIMIT && current(); i++) {
    const prefix = dirs[i] ? dirs[i]!.replace(/\/?$/, '/') : '';
    const { error, value } = await Ed.sync.call({ cmd: 'fs-list', args: [dirs[i] ? { dir: dirs[i] } : {}] });
    if (error || !value || typeof value !== 'object' || !('entries' in value) || !Array.isArray(value.entries)) continue;
    for (const e of value.entries) {
      if (!e || typeof e.name !== 'string') continue;
      if (e.name.startsWith('.')) continue;
      const name = prefix + e.name;
      if (e.kind === 'dir' && dirs.length < PROJECT_LIMIT) dirs.push(name);
      else if (e.kind === 'file' || (e.kind === 'link' && !e.dir)) {
        found.push(name);
        if (found.length === PROJECT_LIMIT) break;
      }
    }
  }
  return found;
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
  const windows = Ed.windowList();
  const other = windows.find(w => w !== origin && !w.dedicated);
  const viewport = (w: EdWindow) => ({ start: w.start, _hs: w._hs });
  const originalViews = windows.map(w => [w, viewport(w)] as const);
  let target: EdWindow | null = null;
  let saved: { buffer: EdBuffer; pt: number; start: number; _hs: number | undefined } | null = null;
  // Use the ordinary window machinery but don't put an ephemeral split in winner history.
  function transient<T>(change: () => T): T {
    const { winHistory, winFuture } = frame;
    frame.winHistory = [];
    try { return change(); } finally { frame.winHistory = winHistory; frame.winFuture = winFuture; }
  }
  function clear() {
    if (!target) return;
    if (Ed.windowList().includes(target)) {
      if (saved) Object.assign(target, saved);
      else transient(() => Ed.deleteWindow(target!));
    }
    target = null;
    saved = null;
  }
  return {
    clear,
    show({ buffer, point, start }: Preview) {
      if (!target) {
        target = other && Ed.windowList().includes(other) ? other : transient(() => Ed.splitWindow(origin, 'right'));
        if (target === other) saved = { buffer: target.buffer, pt: target.pt, ...viewport(target) };
      }
      // setWindowBuffer would touch MRU order, previous buffers and the old buffer's lastStart.
      // Point in this unselected window is independent of the displayed buffer's point.
      target.buffer = buffer;
      target.pt = point;
      target.start = start;
      target._hs = 0;
    },
    close() {
      clear();
      for (const [w, view] of originalViews) Object.assign(w, view);
    },
  };
}

L.CMD('command-palette', '', '', 'Search buffers (b:), recent files (r:), project files (f:), Brain notes (n:), tasks (t:) and commands (c:).', async () => {
  const owner = E.frame, frame = owner || E.implicit, origin = frame.sel;
  if (!origin) return false;
  const preview = previewWindow(frame, origin), files = Ed.host.files, brain = globalThis.EdBrainPicker;
  const savedFiles = files ? [] : Ed.Store.list();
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
    if (b.name.startsWith(' ')) continue;
    const name = b.name;
    add(`b:${name}`, { kind: 'b', label: name, buffer: b });
  }
  const fileBuffer = (name: string) => openFiles.get(files ? files.resolve(name) : name) ?? openFiles.get(name);
  let canonical: Map<string, EdBuffer> | undefined;
  function previewFile(name: string, label: string, current: () => boolean): PreviewData {
    const b = fileBuffer(name);
    if (b) return live(b);
    try {
      if (files) {
        const real = files.truename(name);
        if (!canonical) {
          canonical = new Map();
          for (const [path, buffer] of openFiles) if (!buffer.shared) canonical.set(files.truename(path), buffer);
        }
        const open = canonical.get(real);
        if (open) return live(open);
        // Don't try to read a named pipe or special device just because it was highlighted.
        if (files.tree && files.tree.entry(real)?.kind !== 'file') return null;
      }
      const text = Ed.Store.get(name);
      if (text === null && !files && Ed.sync?.started) {
        return Ed.sync.call({ cmd: 'fs-preview', args: [{ path: name }] }).then(({ value }) => {
          const body = value && typeof value === 'object' && 'text' in value ? value.text : null;
          return current() && typeof body === 'string' ? textPreview(label, body) : null;
        });
      }
      return text === null ? null : textPreview(label, text);
    } catch { return null; }
  }
  for (const name of Ed.hooks.recentVisits?.() ?? []) add(`r:${name}`, { kind: 'r', label: name, file: name });
  for (const name of projectFiles(savedFiles, files)) add(`f:${name}`, { kind: 'f', label: name, file: name });
  for (const name of Ed.commandNames()) add(`c:${name}`, { kind: 'c', label: name });
  let all = KINDS.flatMap(kind => groups[kind]);
  const complete = (input: string) => {
    const pick = picks.get(input);
    if (pick) return pick.exact ??= [input]; // TAB and history can round-trip the candidate key.
    const kind = kindOf(input);
    return kind ? groups[kind] : all;
  };

  function previewPick(pick: Pick, current: () => boolean): PreviewData {
    switch (pick.kind) {
      case 'b': return live(pick.buffer);
      case 'r': case 'f': return previewFile(pick.file, pick.label, current);
      case 'n': case 't': return brain!.preview(pick.row.id).then(text => current() ? textPreview(`*${pick.label}*`, text, 'org-mode') : null);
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
  let selected: string | null = null, refreshing = false;
  const active = () => (!owner || E.frames.includes(owner)) && frame.mini?.opts === opts && !frame.mini.done ? frame.mini : null;
  function onSelect(key: string | null) {
    if (refreshing || key === selected) return;
    selected = key;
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
    const held = m.cacheKey === frame.minibuf.text ? m.cache?.[m.index] : undefined;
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
    refresh(m, held);
  }
  function refresh(m: EdMini, held?: string) {
    all = KINDS.flatMap(kind => groups[kind]);
    m.cache = null;
    refreshing = !!held;
    let sorted: string[];
    try { sorted = Ed.miniCandidates(); } finally { refreshing = false; }
    if (held && !m.pending) {
      m.index = Math.max(0, sorted.indexOf(held));
      onSelect(sorted[m.index] ?? null);
    }
    Ed.scheduleRender();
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
    kind: 'command-palette', require: true, listOrder: true, query: input => picks.has(input) ? '' : queryOf(input),
    label: key => picks.get(key)!.label,
    group: key => KINDS.indexOf(picks.get(key)!.kind),
    annotate: key => {
      const pick = picks.get(key)!;
      let why = '';
      switch (pick.kind) {
        case 'b': why = Ed.annotateBuffer(pick.label); break;
        case 'r': case 'f': why = fileBuffer(pick.file) ? 'visiting' : ''; break;
        case 'n': case 't': why = pick.row.annotation; break;
        case 'c': why = Ed.annotateCommand(pick.label); break;
      }
      return KIND_LABEL[pick.kind] + (why ? '  ' + why : '');
    },
    onChange, onSelect,
    onExit: () => { clearTimeout(searchTimer); Ed.withFrame(frame, preview.close); },
  };
  const answer = Ed.readMini('Palette (b:/r:/f:/c:/n:/t:) ', '', complete, opts);
  if (brain && active()) void brain.search().then(rows => {
    if (!active()) return;
    recentBrain = rows;
    Ed.withFrame(frame, publishBrain);
  }, () => {});
  if (!files && Ed.sync?.started) void servedProjectFiles(() => !!active()).then(names => {
    const m = active();
    if (!m || !names.length) return;
    Ed.withFrame(frame, () => {
      const held = m.cacheKey === frame.minibuf.text ? m.cache?.[m.index] : undefined;
      groups.f = groups.f.slice();
      for (const name of names) add(`f:${name}`, { kind: 'f', label: name, file: name });
      refresh(m, held);
    });
  }, () => {});
  const pick = picks.get(await answer)!;
  switch (pick.kind) {
    case 'b': Ed.setWindowBuffer(pick.buffer); break;
    case 'r': case 'f': await Ed.visit(pick.file); break;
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
