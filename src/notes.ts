/* Local Markdown notes and calendar input shared by Brain commands. */
type NotesLocation = { buffer: EdBuffer; pos: number } | { path: string; line: number };
interface NotesApi {
  keyOf(prompt: string, keys: string[]): Promise<string>;
  serverFiles(): boolean;
  journalSource(buffer: EdBuffer): BrainJournalDraft | undefined;
  createNote(title: string): Promise<{ id: string; file: string; cursor: number; buffer: EdBuffer }>;
  visitNote(file: string, display?: boolean): EdBuffer | null | Promise<EdBuffer | null | false>;
  findId(id: string, local?: boolean): Promise<NotesLocation | null>;
  idAtPoint(buffer: EdBuffer): string | null;
  idPosition(buffer: EdBuffer, id: string): number;
  gotoId(buffer: EdBuffer, id: string | null): void;
}

(function () {
'use strict';
const { L, Ed } = globalThis, { D, signal, intern } = L;
const { bol, eol } = Ed;
const boardRequest = async ([name, json]: SchemeValue[]) => {
  const command = L.S.str(name);
  if (!command.startsWith('notes-')) return signal('user-error', 'Expected a notes board command');
  let args: unknown = [];
  if (json !== undefined && json !== false) {
    try { args = JSON.parse(L.S.str(json)); }
    catch { return signal('user-error', 'Board arguments must be a JSON array'); }
  }
  if (!Array.isArray(args)) return signal('user-error', 'Board arguments must be a JSON array');
  const result = await Ed.sync.call({ cmd: command, args });
  if (result.error) return signal(result.error.condition, result.error.report);
  return Ed.sync.fromJSON(result.value);
};
const boardProcedure = D('notes-board-request', 'COMMAND [JSON-ARGUMENTS]', 'Call a board endpoint using its JSON arguments and return the result as Scheme data.', boardRequest) as SchemeProcedure;
boardProcedure.gen = function* (args): SchemeGen {
  return (yield new L.S.Block(boardRequest(args), 'the board request')) as SchemeValue;
};
/* The journal fences follow text into comparison and task capture buffers. */
const journalSource = (b: EdBuffer) => b.brainNote?.journal ?? b.brainJournalComparison ?? b.capture?.journal;
D('%notes-journal-date', '', 'Authored date of the current private journal context, or #f.', () => {
  const b = Ed.E.current;
  return (journalSource(b) ?? (b.excerpt?.source && journalSource(b.excerpt.source)))?.date ?? false;
});
async function keyOf(prompt: string, keys: string[]) {
  const c = await Ed.readChar(prompt), k = L.chr(c) ?? String(c);
  return keys.includes(k) ? k : signal('user-error', `Invalid key ${k}`);
}

const markdownFile = (path: string) => /\.(?:md|markdown)$/i.test(path);
// The static console tries a socket even on a daemon-free site. A welcome
// selects the server store; losing that socket does not switch back to local.
const attached = () => !!Ed.sync?.started && (!Ed.host.asyncFiles || !!Ed.sync.welcome || Ed.sync.ready);
const visitNote = (file: string, display = true) => Ed.visit(attached() ? Ed.servedName(file) : file, display);

/* Metadata lives in a closed front matter block, not in an arbitrary line named id. */
const META_DELIM = /^---[ \t]*\r?$/;
const ID_FIELD = /^id:[ \t]*(.*)$/i, NOTE_ID = /^[\w-]+$/;
function noteIdScalar(s: string) {
  const scalar = s.trim();
  let value: unknown = scalar;
  if (scalar.startsWith('"')) {
    try { value = JSON.parse(scalar); } catch { return null; }
  } else if (scalar.startsWith("'") && scalar.endsWith("'")) value = scalar.slice(1, -1);
  return typeof value === 'string' && NOTE_ID.test(value) ? value : null;
}
function frontMatter(rope: Rope) {
  const start = eol(rope, 0);
  if (!META_DELIM.test(rope.slice(0, start))) return null;
  let id: string | null = null, field: { from: number; to: number } | undefined;
  for (let from = start + 1; from < rope.length;) {
    const to = eol(rope, from), line = rope.slice(from, to);
    if (META_DELIM.test(line)) return { id, field, insert: start + 1, end: to, newline: rope.charAt(start - 1) === '\r' ? '\r\n' : '\n' };
    const m = ID_FIELD.exec(line.trimEnd());
    if (m) { id = noteIdScalar(m[1]); field = { from, to: to - Number(line.endsWith('\r')) }; }
    from = to + 1;
  }
  return null;
}
const wholeNoteView = (b: EdBuffer) => Ed.bufferLive(b) && !b.restriction &&
  !b.excerpt && !b.excerptList && !Ed.inlineSource(b) && !Ed.listLanguageDisplay(b);
type NoteView = { rope: Rope; ver?: number; restriction?: EdBuffer['restriction'] };
function visibleId(fm: ReturnType<typeof frontMatter>, q: EdBuffer['restriction']) {
  return fm?.field && (!q || fm.field.from >= q.s && fm.field.to <= q.e) ? fm.id : null;
}
function idAtPoint(b: EdBuffer): string | null {
  if (!Markdown.isMarkdown(b)) return null;
  const rope = b.rope, fm = frontMatter(rope), q = b.restriction;
  let level = 7;
  for (let pos = bol(rope, b.pt); pos >= (q?.s ?? 0) && pos > (fm?.end ?? -1);) {
    const end = eol(rope, pos), line = rope.slice(pos, end), heading = Markdown.headingOnLine(b, pos, end, line);
    if (heading && heading < level) {
      const id = Markdown.headingIdentifier(line);
      if (id) return id;
      level = heading;
      if (level === 1) break;
    }
    if (!pos) break;
    pos = bol(rope, pos - 1);
  }
  return visibleId(fm, q);
}

function idPosition(view: NoteView, id: string) {
  const r = view.rope, fm = frontMatter(r);
  if (visibleId(fm, view.restriction) === id) return view.restriction?.s ? fm!.field!.from : 0;
  return Markdown.headingIdPosition(view, fm ? fm.end + 1 : 0, id);
}
function gotoId(b: EdBuffer, id: string | null) {
  const pos = id ? idPosition(b, id) : b.restriction?.s ?? 0;
  if (pos < 0 && b.restriction) return;
  b.pt = Math.max(0, pos);
  if (pos > 0) { Markdown.reveal(b, pos); Ed.E.recenter = 'center'; }
}
D('%notes-open-id', 'ID SERVED?', 'Find ID in the live Markdown files on this backend.', ([id, served]: SchemeValue[]) => {
  if (typeof id !== 'string' || !NOTE_ID.test(id)) return false;
  const current = Ed.E.current;
  if (current.excerpt?.source && Ed.bufferLive(current) && Markdown.isMarkdown(current) && !!current.excerpt.source.shared === !!served) {
    const pos = idPosition(current, id);
    if (pos >= 0) return [current, pos];
  }
  for (const b of Ed.E.buffers) {
    if (!b.file || !markdownFile(b.file) || !!b.shared !== !!served) continue;
    const pos = idPosition(b, id);
    if (pos >= 0) return [b, pos];
  }
  return false;
});
Ed.blockingEditorPrimitive('%notes-indexed-id', 'ID SERVED?', 'Ask the selected notes index for the path and line of ID.', async ([id, served]) => {
  if (typeof id !== 'string' || !NOTE_ID.test(id)) return false;
  if (served) {
    const r = await Ed.sync.call({ cmd: 'notes-file-by-id', args: [id] });
    const hit = r.value;
    return hit && typeof hit === 'object' && 'path' in hit && 'line' in hit && typeof hit.path === 'string' && typeof hit.line === 'number'
      ? [hit.path, hit.line] : false;
  }
  if (L.fnOrNull(intern('%local-note-id-location'))) {
    const hit = L.call('%local-note-id-location', [id]);
    return Array.isArray(hit) && typeof hit[0] === 'string' && typeof hit[1] === 'number'
      ? hit : false;
  }
  const files = Ed.host.asyncFiles;
  if (files) {
    const root = files.resolve(!attached() ? String(L.get('notes-directory') || '') : '');
    if (root !== '/browser' && !root.startsWith('/browser/')) return false;
    return Ed.jobs.wait(Ed.jobs.start({ name: 'Look up Markdown ID', foreground: true, quiet: true }, async ctx => {
      const paths: string[] = [], limit = 4 << 20; // Same per-note bound as the native index.
      const inventory = await Stack.projectFiles({ kind: 'browser', root }, ctx, batch => {
        for (const path of batch) if (markdownFile(path)) paths.push(path);
      });
      for (const path of paths) {
        ctx.throwIfCancelled();
        if (Ed.findLocalFile(path)) continue;
        const entry = await files.entry(path);
        if (!entry || entry.kind !== 'file' || entry.size > limit) continue;
        const snap = await files.read(path, limit);
        ctx.throwIfCancelled();
        if (!snap) continue;
        const { rope, format } = await Ed.decodeDiskBytes(snap.bytes, undefined, ctx.onCancel);
        ctx.throwIfCancelled();
        if (format.binary || rope.indexOf(id) < 0) continue;
        const pos = idPosition({ rope }, id);
        if (pos >= 0) return [path, rope.lineOf(pos)];
      }
      if (inventory.truncated || inventory.skippedDirs) return signal('user-error', 'Browser note inventory incomplete');
      return false;
    }));
  }
  for (const path of Ed.Store.list()) {
    if (!markdownFile(path) || Ed.bufferAtFile(path, false)) continue;
    const text = Ed.Store.get(path);
    if (!text?.includes(id)) continue;
    const rope = Rope.from(text), pos = idPosition({ rope }, id);
    if (pos >= 0) return [path, rope.lineOf(pos)];
  }
  return false;
});
// Indexes return paths on a particular backend. A customization can choose
// another path, but must not hand a desktop-local path to edwind or vice versa.
function indexedPath(path: string, served: boolean) {
  const { remoteFiles, servedFileId, servedRoot } = Ed.hooks;
  const wrongBackend = () => signal('user-error', 'The indexed path belongs to another file backend');
  if (remoteFiles?.isPath(path)) return wrongBackend();
  if (servedFileId) {
    const name = served && servedRoot && !/^(?:[/\\~]|[a-z]:)/i.test(path) ? servedRoot.replace(/\/?$/, '/') + path : path;
    const id = servedFileId(name);
    return (id !== null) === served ? id ?? path : wrongBackend();
  }
  if (Ed.host.asyncFiles) {
    const local = Ed.browserFilePath(path);
    return (local === null) === served ? local ?? path : wrongBackend();
  }
  return path;
}
async function findId(id: string, local = false): Promise<NotesLocation | null> {
  const served = !local && !!attached();
  const hit = await Ed.callWithEditorIO(intern('notes--find-id'), [id, served]) as false | [EdBuffer | string, number];
  if (!hit || served !== (!local && !!attached())) return null;
  const [target, line] = hit;
  if (typeof target !== 'string') return { buffer: target, pos: line };
  // An index entry cannot supersede the current contents of an open visitor.
  const path = indexedPath(target, served);
  const open = served ? Ed.sync.buffers.has(path) || Ed.bufferAtFile(path, true) : Ed.findLocalFile(path);
  return open ? signal('user-error', `The current buffer does not expose note ID "${id}"`) : { path, line };
}

D('%notes-front-matter-id', '', 'Read the ID only if its field is accessible in this Markdown view.', () => {
  const b = Ed.E.current;
  return Markdown.isMarkdown(b) && (visibleId(frontMatter(b.rope), b.restriction) ?? false);
});
D('%notes-id-site', '', 'Whole note edit facts #(ID FIELD? START END NEWLINE TARGET), or #f.', () => {
  const b = Ed.E.current;
  if (b.mode !== 'markdown-mode' || !wholeNoteView(b)) return false;
  const fm = frontMatter(b.rope), start = fm && (fm.field?.from ?? fm.insert) + 1;
  const newline = fm?.newline ?? (b.rope.charAt(eol(b.rope, 0) - 1) === '\r' ? '\r\n' : '\n');
  return [fm?.id ?? false, !!fm?.field, start || false, fm?.field ? fm.field.to + 1 : start || false, newline,
    !fm?.id ? Ed.captureBufferEditTarget() : false];
});

D('%notes-uuid', '', 'Return a random note identifier.', () => crypto.randomUUID());
D('%notes-nfkd', 'TEXT', 'Return the Unicode compatibility decomposition of TEXT.', ([text]: SchemeValue[]) => L.S.str(text).normalize('NFKD'));
interface CaptureOrigin {
  frame: EdFrameState; sync: EdSyncApi | null; root: string; files?: EdHostFiles; browser?: EdHostAsyncFiles;
  thread: SchemeThreadState | null; nativeRoot?: string; check(committed?: boolean): void;
}
const captureOrigins = new WeakMap<object, CaptureOrigin>();
D('%notes-capture-origin', '', 'Capture the current window and file backend before reading a note title or template.', () => {
  const { E, host } = Ed, frame = E.frame ?? E.implicit, { sel, tab } = frame, buffer = E.current;
  const { file, restriction, excerpt } = buffer, binding = sel?.displayBinding;
  const { files, asyncFiles: browser, storage } = host, cwd = files?.cwd, remote = Ed.hooks.remoteFiles;
  const sync = attached() ? Ed.sync : null, socket = sync?.sock;
  const setting = L.get('notes-directory'), root = String(setting || '').replace(/(?<=[^/])$/, '/');
  const journal = () => journalSource(buffer) || excerpt?.source && journalSource(excerpt.source);
  if (journal()) return signal('user-error', 'Journal text cannot be captured in a Markdown file; use a held Brain note.');
  if (sync && (!socket || sync.state !== 'online' || sync.closing))
    return signal('user-error', 'Reconnect to edwind to create a note.');
  if (host.private) return signal('user-error', 'This private frame cannot capture to files.');
  const nativeRoot = !sync && !browser && files ? files.truename(root || files.cwd) : undefined;
  const check = (committed = false) => {
    if (frame !== (E.frame ?? E.implicit) || frame !== E.implicit && !Ed.frameLive(frame) || frame.tab !== tab || frame.sel !== sel ||
        sel?.displayBinding !== binding || sel?.buffer !== buffer || !Ed.bufferLive(buffer) || frame.mini ||
        buffer.file !== file || buffer.restriction !== restriction || buffer.excerpt !== excerpt || journal() ||
        Ed.host !== host || host.private || host.files !== files || host.asyncFiles !== browser || host.storage !== storage ||
        files?.cwd !== cwd || Ed.hooks.remoteFiles !== remote || L.get('notes-directory') !== setting ||
        sync !== (attached() ? Ed.sync : null) || sync && (sync.sock !== socket || sync.state !== 'online' || sync.closing))
      return Ed.userErrorInFrame(frame, committed ? 'The note was created, but the capture origin changed.' : 'Note capture origin changed.');
  };
  check();
  const token = {};
  captureOrigins.set(token, { frame, sync, root, files, browser, thread: L.S.threadState, nativeRoot, check });
  return token as SchemeValue;
});

const captureFormat: EdFileFormat = { encoding: 'utf-8', bom: false, eol: 'lf', binary: false };
async function createCapturedFile(origin: CaptureOrigin, path: string, text: string, notCancelled: () => void, register: EdRegisterCancel) {
  const { sync, root, files, browser, frame } = origin;
  const check = (committed = false) => { notCancelled(); origin.check(committed); };
  if (!markdownFile(path) || path.startsWith('~') || /[\\:\p{Cc}\p{Cs}]/u.test(path) ||
      path.split('/').some(s => !s || /[. ]$/.test(s) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(s)))
    return signal('user-error', 'A note capture path must be a relative Markdown file within the notes root.');
  check();
  if (sync) {
    let cancelOpen: (() => void) | undefined;
    const unwatch = sync.on('state', state => { if (state !== 'online') cancelOpen?.(); });
    const b = await sync.open(path, { create: true, register(cancel) {
      register(cancel); cancelOpen = cancel; if (sync.state !== 'online') cancel();
    } }).finally(unwatch);
    check();
    if (!b?.shared || typeof b.id !== 'string' || !b.file || b.readOnly || b.modified || b.meta?.diskChanged)
      return signal('file-error', 'The server capture target is unavailable, read-only or modified.');
    const receipt = await sync.prepareSaveAs(b, path, true, frame === Ed.E.implicit ? null : frame as EdFrame, check);
    check();
    if (receipt.exists) return false;
    const result = await receipt.commit(text);
    if (result.error) return Ed.userErrorInFrame(frame, result.error.report, result.error.condition === 'disconnected' ? 'file-outcome-unknown' : 'file-error');
    check(true);
    if (!Ed.bufferLive(b) || sync.buffers.get(b.id) !== b) return signal('file-error', 'The created server buffer is no longer live.');
    Ed.withCommandFrame(frame, () => { Ed.hooks.visited?.(b, path, true); Ed.runFileVisitHooks(b); });
    return b;
  }
  const name = root + path;
  if (Ed.hooks.remoteFiles?.isPath(name) || /^\/device(?:\/|$)/.test(name)) return signal('user-error', 'Capture requires a local notes root.');
  const file = (browser ?? files)?.resolve(name) ?? name;
  if (Ed.findLocalFile(file)) return false;
  let snapshot: string | (EdDecodedFile & { diskRevision?: EdDiskFileRevision; revision?: string }) = text;
  const available = () => {
    check();
    if (Ed.findLocalFile(file)) return signal('file-error', 'A buffer has opened the capture target.');
  };
  if (browser) {
    if (!file.startsWith('/browser/') || !browser.inspectLifecycle)
      return signal('file-error', 'Capture requires a checked Browser files target.');
    // The receipt uses an IndexedDB transaction or OPFS under Web Locks, not the page's storage.
    const permit = await browser.inspectLifecycle(file, false, { check, checkBinding: check });
    check();
    if (permit.revision !== null) return false;
    snapshot = { text, ...captureFormat, revision: await permit.write(EdFileCodec.encode(text, captureFormat), available) };
  } else if (files) {
    const basedir = root || files.cwd, base = origin.nativeRoot!, parent = file.slice(0, file.lastIndexOf('/') + 1);
    const withinRoot = () => {
      available();
      const realParent = files.truename(parent).replace(/\/?$/, '/');
      if (files.truename(basedir) !== base || !realParent.startsWith(base.replace(/\/?$/, '/')) || files.truename(file) !== file)
        return signal('file-error', 'The capture target is a link or has left the notes root.');
    };
    withinRoot();
    const expected = await (files.diskStateAsync?.(file, undefined, register) ?? files.diskState?.(file));
    check();
    if (!expected || expected.kind === 'other') return signal('file-error', 'Cannot verify the local capture target.');
    if (expected.kind === 'file') return false;
    withinRoot();
    const diskRevision = files.writeCheckedAsync
      ? await files.writeCheckedAsync(file, new Rope(text), captureFormat, expected, false, withinRoot)
      : files.writeChecked?.(file, text, captureFormat, expected);
    if (!diskRevision) return signal('file-error', 'This host cannot create a checked local file.');
    snapshot = { text, ...captureFormat, diskRevision };
  } else {
    // Only the headless memory store can check and publish in one synchronous turn.
    if (Ed.host.kind !== 'node' || Ed.host.storage.flush) return signal('file-error', 'This host has no checked file store.');
    if (Ed.Store.get(file) !== null) return false;
    if (!Ed.Store.set(file, text, captureFormat)) return signal('file-error', `Cannot save ${file}`);
  }
  check(true);
  return Ed.withCommandFrame(frame, () => Ed.openLocalFile(file, false, () => snapshot, false, undefined, true, { fresh: true }))
    ?? signal('file-error', 'The note was created, but its buffer has already been opened.');
}
const createCaptured = D<SchemeProcedure>('%notes-create!', 'ORIGIN PATH INITIAL-TEXT',
  'Create and return an undisplayed Markdown buffer, or #f for an existing file. Never replace existing text.',
  () => signal('cannot-block', 'Note capture requires a cooperative command.'));
createCaptured.gen = function* ([token, path, text]) {
  if (!L.S.canSuspendHere()) return signal('cannot-block', 'Note capture requires a cooperative command.');
  const origin = typeof token === 'object' && token ? captureOrigins.get(token) : undefined;
  if (!origin || origin.thread !== L.S.threadState || origin.frame !== (Ed.E.frame ?? Ed.E.implicit) ||
      typeof path !== 'string' || typeof text !== 'string')
    return signal('user-error', 'Note capture requires its original command and frame, a path and initial text.');
  captureOrigins.delete(token as object);
  let cancelled = false, stop: (() => void) | undefined;
  try {
    const created = (yield new L.S.Block(createCapturedFile(origin, path, text,
      () => { if (cancelled) L.quit(true); }, cancel => { stop = cancel; }), 'note capture')) as SchemeValue;
    origin.check(created !== false);
    return created;
  } catch (e) {
    if (e instanceof L.SchemeError) throw e;
    return Ed.userErrorInFrame(origin.frame, Ed.errorText(e), 'file-error');
  }
  finally { cancelled = true; stop?.(); }
};

async function createNote(title: string) {
  const [id, file, cursor, buffer] = await Ed.callWithEditorIO(intern('notes--capture'), [title]) as [string, string, number, EdBuffer];
  return { id, file, cursor, buffer };
}

const Notes: NotesApi = { keyOf, serverFiles: attached, journalSource, createNote, visitNote, findId, idAtPoint, idPosition, gotoId };
globalThis.Notes = Notes;
})();
