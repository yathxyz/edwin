/* Side previews and host requests used by Scheme completion sources. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E;
type FileBackend = EdProjectScope['kind'] | false;
type Preview = { buffer: EdBuffer; point: number; start: number };
type PreviewData = Preview | null | Promise<Preview | null>;

const live = (buffer: EdBuffer): Preview => ({ buffer, point: buffer.pt, start: buffer.lastStart || 0 });
function textPreview(name: string, text: string, mode?: string): Preview {
  // A detached, read-only buffer: no buffer-list, editing, visit or save-place hooks.
  const buffer = new Ed.Buffer(name);
  buffer.rope = new globalThis.Rope(text);
  buffer.readOnly = true;
  if (mode) buffer.mode = mode;
  return { buffer, point: 0, start: 0 };
}

function readerFrame() {
  const minibuf = E.minibuf;
  if (E.frame?.minibuf === minibuf) return E.frame;
  if (E.implicit.minibuf === minibuf) return E.implicit;
  // A minibuffer callback can run under withFrame while another frame is selected.
  return E.frames.find(f => f.minibuf === minibuf)!;
}

function readerActive(frame: EdFrameState, mini: EdMini | null) {
  return (frame === E.implicit || E.frames.includes(frame as EdFrame)) &&
    (!mini || (frame.mini === mini && !mini.done));
}

function fileBuffer(name: string, backend: FileBackend, remote: boolean) {
  const matchesShared = (b: EdBuffer, path: string) => b.file === path || b.id === path;
  if (backend === 'served') return E.buffers.findLast(b => b.shared && matchesShared(b, name));
  const absolute = !remote && Ed.host.files ? Ed.host.files.resolve(name) : name;
  const includeShared = backend !== 'local' && backend !== 'browser';
  let resolved: EdBuffer | undefined, shared: EdBuffer | undefined, resolvedShared: EdBuffer | undefined;
  for (let i = E.buffers.length - 1; i >= 0; i--) {
    const b = E.buffers[i];
    if (!b.shared) {
      if (b.file === name) return b;
      if (!resolved && b.file === absolute) resolved = b;
    } else if (includeShared) {
      if (!shared && matchesShared(b, name)) shared = b;
      if (!resolvedShared && matchesShared(b, absolute)) resolvedShared = b;
    }
  }
  return resolved ?? shared ?? resolvedShared;
}

const FILE_PREVIEW_LIMIT = 65536;
function previewFile(name: string, label: string, backend: FileBackend, owner: EdFrame | null,
  current: () => boolean, onCancel: (cancel: () => void) => void): PreviewData {
  const remote = Ed.hooks.remoteFiles, files = Ed.host.files, isRemote = !!remote?.isPath(name);
  const b = fileBuffer(name, backend, isRemote);
  if (b) return live(b);
  if (isRemote) return remote!.preview(name, onCancel)
    .then(text => current() && text !== null ? textPreview(label, text) : null);
  const browser = Ed.host.asyncFiles;
  if (browser && (backend === 'browser' || (backend === false && /^\/(?:browser|device)\//.test(name)))) {
    // Read only a small excerpt, without visiting the file.
    return browser.read(name, FILE_PREVIEW_LIMIT).then(saved => {
      if (!current() || !saved) return null;
      const file = EdFileCodec.decode(saved.bytes);
      return file.binary ? null : textPreview(label, file.text);
    });
  }
  if (backend === 'served' || (!files && Ed.sync?.started)) {
    return Ed.sync.call({ cmd: 'fs-preview', args: [{ path: name }], frame: owner }).then(({ value }) => {
      const body = value && typeof value === 'object' && 'text' in value ? value.text : null;
      return current() && typeof body === 'string' ? textPreview(label, body) : null;
    });
  }
  if (files) return files.preview(name, onCancel)
    .then(text => current() && text !== null ? textPreview(label, text) : null);
  const text = Ed.Store.get(name);
  return text === null ? null : textPreview(label, text.length > FILE_PREVIEW_LIMIT ? text.slice(0, FILE_PREVIEW_LIMIT) + '\n…' : text);
}

function previewCommand(name: string, current: () => boolean): PreviewData {
  const command = L.intern(name), fn = L.fnOrNull(command), keys = Ed.whereIs(command);
  const docs = fn && Ed.hooks.loadPrimitiveDocs?.(fn);
  const help = () => textPreview(`*${name}*`, `${name}${keys.length ? `\nKeys: ${keys.join(', ')}` : ''}\n\n${fn?.doc || ''}`, 'special-mode');
  return docs ? docs.then(() => current() ? help() : null) : help();
}

function makeSidePreview(): SchemeProcedure {
  const frame = readerFrame(), owner = frame instanceof Ed.Frame ? frame : null;
  const originalViews = Ed.withFrame(frame, () => Ed.windowList().map(w => [w, w.start, w._hs] as const));
  let view: EdWindow | undefined, selected: SchemeValue[] | false = false, version = 0;
  let cancel: (() => void) | undefined;

  function clear() {
    if (!view || frame.preview !== view) return;
    Ed.setWindowPreview(null);
    // The preview never changes real window or buffer points. Restore scroll
    // changed by the temporary renderer layout.
    for (const [w, start, horizontal] of originalViews) { w.start = start; w._hs = horizontal; }
  }
  function show({ buffer, point, start }: Preview) {
    const w = view ??= new Ed.Window(buffer);
    w.buffer = buffer; w.pt = point; w.start = start; w._hs = 0;
    Ed.setWindowPreview(w);
  }
  function read(descriptor: SchemeValue[], current: () => boolean): PreviewData {
    const [kind, value, label, backend] = descriptor;
    switch ((kind as SchemeSym).name) {
      case 'buffer': return E.buffers.includes(value as EdBuffer) ? live(value as EdBuffer) : null;
      case 'file': return previewFile(value as string, label as string, backend as FileBackend, owner, current,
        stop => { if (current()) cancel = stop; else stop(); });
      case 'command': return previewCommand(value as string, current);
      case 'brain': return globalThis.EdBrainPicker?.preview(value as string)
        .then(text => current() ? textPreview(`*${label as string}*`, text, 'markdown-mode') : null) ?? null;
    }
    return null;
  }

  return ([value]) => Ed.withFrame(frame, () => {
    const next = value === false ? false : L.S.vec(value), previous = selected;
    if (next === previous || (next && previous && next.length === previous.length &&
        next.every((part, i) => part === previous[i]))) return false;
    selected = next;
    const selection = ++version, mini = frame.mini, stop = cancel;
    cancel = undefined;
    stop?.();
    const current = () => selection === version && readerActive(frame, mini);
    let data: PreviewData = null;
    try { if (next && current()) data = read(next, current); }
    catch { /* An unavailable preview doesn't prevent selection. */ }
    if (data instanceof Promise) {
      clear();
      void data.then(value => { if (value && current()) Ed.withFrame(frame, () => show(value)); }, () => {});
    } else if (data) show(data);
    else clear();
    return false;
  });
}

L.D('%make-side-preview', '',
  'Return a procedure taking #f to clear, or #(buffer BUFFER), #(file FILE LABEL BACKEND), #(command NAME), or #(brain ID TITLE) to preview.',
  makeSidePreview);

L.D('%preview-file-annotation', 'FILE BACKEND', 'Return the listed file’s SSH and visiting annotation.',
  ([file, backend]: SchemeValue[]) => {
    const name = L.S.str(file), remote = !!Ed.hooks.remoteFiles?.isPath(name), visiting = fileBuffer(name, backend as FileBackend, remote);
    return remote ? visiting ? 'SSH (visiting)' : 'SSH' : visiting ? 'visiting' : '';
  });

L.D('%request-brain-rows', 'QUERY DELAY-MS RECEIVE',
  'After DELAY-MS, request second-brain rows matching QUERY (empty for recent rows) and call RECEIVE with a vector of #(ID KIND TITLE ANNOTATION). Return a procedure that cancels delivery.',
  ([query, delayMs, receive]: SchemeValue[]): SchemeProcedure => {
    const brain = globalThis.EdBrainPicker, frame = readerFrame(), mini = frame.mini;
    const text = L.S.str(query), delay = L.S.num(delayMs), deliver = L.toFn(receive);
    let cancelled = false;
    const active = () => !cancelled && readerActive(frame, mini);
    function request() {
      if (!brain || !active()) return;
      const pending = Ed.withFrame(frame, () => text ? brain.search(text) : brain.search());
      void pending.then(rows => {
        if (!active()) return;
        Ed.withFrame(frame, () => {
          const saved = E.current;
          E.current = frame.mini ? frame.minibuf : frame.sel?.buffer ?? saved;
          try {
            L.resetOps();
            L.apply(deliver, [rows.map(({ id, kind, title, annotation }) => [id, kind, title, annotation])]);
          } catch (error) { Ed.reportError(error); Ed.scheduleRender(); }
          finally { E.current = saved; }
        });
      }, () => {});
    }
    if (delay === 0) request();
    const timer = delay !== 0 && brain ? setTimeout(request, delay) : undefined;
    return () => { cancelled = true; clearTimeout(timer); return false; };
  });

L.D('%visit-listed-file', 'FILE BACKEND', 'Visit a listed file in the background on its explicit local or served backend.', ([file, backend]: SchemeValue[]) => {
  // Listings already identified regular files. Avoid the synchronous Dired stat
  // and attached-frame path routing; keep visits on the listing's backend.
  if (backend === 'local') return Ed.openLocalFile(file as string, true, undefined, true, undefined, true);
  if (backend !== 'served') return L.signal('user-error', 'Unsupported listed-file backend', backend);
  if (Ed.host.files || Ed.host.asyncFiles) return Ed.sync.visit(file as string, true, true);
  return Ed.visitInBackground(file as string);
});

const openBrainChoice = L.D<SchemeProcedure>('%open-brain-choice', 'ID', 'Open the second-brain record ID and return its buffer or #f.',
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
