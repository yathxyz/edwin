// Native notes use the shared index over local disk files, with modified buffers layered on top.
import { NotesIndex, installNotesPrimitives, loadNotesGrammar } from '../../src/notes-index.mts';
import type { IndexEntry } from '../../src/notes-index.mts';
import { MAX_FILE_BYTES, NOTE_EXT, compileGrammar, grepNotes, ignoreMatcher, parseFile } from '../../src/notes-parse.mts';
import type { Grammar, GrepFile } from '../../src/notes-parse.mts';

const POLL_MS = 1000, SLICE_MS = 8, SLICE_ENTRIES = 32;
type DiskNote = { stamp: string; seen: number; entry: IndexEntry | null };
type BufferNote = { buffer: EdBuffer; ver: number; binary: boolean; entry: IndexEntry | null };

function bufferSize(text: string) {
  let bytes = text.length;
  for (let i = 0; i < text.length && bytes <= MAX_FILE_BYTES; i++) {
    const c = text.charCodeAt(i);
    if (!c) return Infinity;
    if (c < 0x80) continue;
    bytes += c < 0x800 ? 1 : 2;
    if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++;
  }
  return bytes;
}

export class StandaloneNotes extends NotesIndex {
  private readonly N = globalThis.__n;
  private readonly H = globalThis.EdNativeHost;
  private readonly Ed = globalThis.Ed;
  private readonly L = globalThis.L;
  private readonly windows = this.N.windows();
  private readonly disk = new Map<string, DiskNote>();
  private overlays = new Map<string, BufferNote>();
  private dir = '';
  private root = '';
  private configured: SchemeValue;
  private ignoreSetting: SchemeValue;
  private keywords: SchemeValue;
  private doneKeywords: SchemeValue;
  private ignored = ignoreMatcher([]);
  private grammar!: Grammar;
  private scan: Generator<void> | null = null;
  private pass = 0;
  private dirty = false;
  private projectionListener: ((changed: boolean) => void) | null = null;
  private projectionChanged = true;
  private projectionReady = false;
  private rootIdentity: { path: string; key: string } | null = null;
  private diskCount = 0;

  constructor() {
    super(target => this.absoluteId(target), (source, target) => {
      const t = this.slashes(target);
      return [this.relativeLink(source.slice(0, source.lastIndexOf('/') + 1) + t), this.relativeLink(t)];
    });
  }

  private slashes(path: string) { return this.windows ? path.replace(/\\/g, '/') : path; }
  private folded(path: string) { return this.windows ? path.toLowerCase() : path; }
  private absolute(path: string) { return path.startsWith('/') || this.windows && /^(?:[a-z]:[/\\]|\\\\)/i.test(path); }
  private relativeLink(path: string) {
    const out: string[] = [];
    for (const segment of path.split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..' && out.length && out[out.length - 1] !== '..') out.pop();
      else out.push(segment);
    }
    return out.join('/') || '.';
  }
  private under(path: string, root: string) {
    if (!root) return null;
    const prefix = root.endsWith('/') ? root : root + '/';
    return this.folded(path).startsWith(this.folded(prefix)) ? path.slice(prefix.length) || null : null;
  }
  private absoluteId(path: string) {
    if (!this.root || !this.absolute(path) || path.includes('\0') || this.Ed.hooks.remoteFiles?.isPath(path)) return null;
    const p = this.H.resolve(path);
    return this.under(p, this.root) ?? this.under(p, this.dir);
  }
  private safeSegment(name: string) {
    return !!name && !name.startsWith('.') && !/[\0/\ud800-\udfff]/u.test(name) && !(this.windows && /[\\:]/.test(name));
  }
  private indexable(id: string) {
    if (!NOTE_EXT.test(id) || this.ignored(id, false)) return false;
    const parts = id.split('/');
    if (!parts.every(p => this.safeSegment(p))) return false;
    let dir = '';
    for (let i = 0; i < parts.length - 1; i++) {
      dir = dir ? dir + '/' + parts[i] : parts[i];
      if (this.ignored(dir, true)) return false;
    }
    return true;
  }
  private realpath(path: string) {
    const real = this.N.realpath(path);
    if (real === null || !this.windows) return real;
    return this.H.resolve(this.slashes(real).replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/(?=[a-z]:\/)/i, ''));
  }
  private canonical(path: string) {
    const real = this.realpath(path);
    return real !== null && this.folded(real) === this.folded(path) ? real : null;
  }
  private path(id: string) { return this.H.join(this.root, id); }
  private fileEntry(path: string) {
    const info = this.N.lstat(path);
    return info?.kind === 'file' && this.canonical(path) !== null ? info : null;
  }
  private readDisk(path: string) {
    // The bounded reader refuses nonregular files and final symlinks even if the entry changed since lstat.
    try {
      const data = this.Ed.host.files!.readRegularDisk!(path, MAX_FILE_BYTES);
      if (data && this.canonical(path) !== null) return data.binary ? null : data.text;
    } catch { /* entry unreadable or replaced */ }
    return undefined;
  }
  private parse(id: string, text: string, mtimeMs: number, size: number, fromBuffer: boolean): IndexEntry {
    const rec = parseFile(id, text, this.grammar);
    rec.file.mtime = fromBuffer ? null : mtimeMs;
    return { id, mtimeMs, size, rec, fromBuffer };
  }
  private publish(id: string) {
    const overlay = this.overlays.get(id);
    const entry = overlay ? overlay.entry : this.disk.get(id)?.entry;
    if (!entry) { if (this.files.delete(id)) this.dirty = true; }
    else if (this.files.get(id) !== entry) { this.files.set(id, entry); this.dirty = true; }
  }
  private flush() {
    if (!this.dirty) return;
    this.dirty = false;
    this.projectionChanged = true;
    this.changed();
    this.L.set('notes-generation', this.gen);
    this.Ed.scheduleRender();
  }
  private configure(rebuild: boolean) {
    const configured = this.L.get('notes-directory');
    if (configured !== this.configured) {
      this.configured = configured;
      this.dir = typeof configured === 'string' && configured && !configured.includes('\0') && !this.Ed.hooks.remoteFiles?.isPath(configured)
        ? this.H.resolve(configured) : '';
    }
    const real = this.dir ? this.realpath(this.dir) : null;
    const root = real && this.N.lstat(real)?.kind === 'dir' ? real : '';
    const ignore = this.L.get('notes-index-ignore'), keywords = this.L.get('notes-task-keywords'), done = this.L.get('notes-done-keywords');
    const newGrammar = rebuild || !this.grammar || keywords !== this.keywords || done !== this.doneKeywords;
    if (newGrammar) {
      this.grammar = compileGrammar(loadNotesGrammar(this.L));
      this.keywords = keywords;
      this.doneKeywords = done;
    }
    const rootKey = root && this.projectionListener ? this.N.aiFileIdentity(root, true) : null;
    const sourceChanged = rootKey !== (this.rootIdentity?.key ?? null);
    if (root !== this.root || sourceChanged) this.rootIdentity = rootKey ? { path: root, key: rootKey } : null;
    if (root !== this.root || sourceChanged || ignore !== this.ignoreSetting || newGrammar) {
      this.root = root;
      this.ignoreSetting = ignore;
      this.ignored = ignoreMatcher(this.L.arr(ignore));
      this.scan = null;
      this.projectionReady = false;
      this.disk.clear();
      this.diskCount = 0;
      this.overlays.clear();
      this.files.clear();
      this.dirty = true;
    }
  }

  watchProjection(listener: (changed: boolean) => void) { this.projectionListener = listener; }
  private completedScan() {
    if (!this.projectionListener) return;
    this.projectionReady = true;
    const changed = this.projectionChanged;
    this.projectionChanged = false;
    this.projectionListener(changed);
  }
  projectionRoot() {
    if (this.scan) { this.projectionChanged = true; return null; }
    const root = this.rootIdentity;
    return this.projectionReady && root && this.realpath(this.dir) === root.path &&
      this.N.aiFileIdentity(root.path, true) === root.key ? root : null;
  }
  projectionSaved(id: string, entry: IndexEntry) { return !entry.fromBuffer && !this.overlays.has(id); }
  private projectionModified(id: string) {
    return this.Ed.E.buffers.some(b => b.modified && !b.shared && b.file && this.absoluteId(b.file) === id);
  }
  projectionCurrent(id: string, entry: IndexEntry) {
    const disk = this.disk.get(id), path = this.path(id);
    return !!disk && disk.entry === entry && !this.projectionModified(id) &&
      this.canonical(path) !== null && this.N.fileStamp(path) === disk.stamp;
  }
  projectionAbsent(id: string) {
    // Not even a new unsaved buffer is evidence of a populated, mounted corpus.
    return this.diskCount > 0 && id.split('/').every(part => this.safeSegment(part)) &&
      !this.projectionModified(id) && this.N.pathAbsent(this.path(id));
  }

  private deleteDisk(id: string) {
    const disk = this.disk.get(id);
    if (!disk) return;
    this.disk.delete(id);
    if (disk.entry) this.diskCount--;
    this.projectionChanged = true;
    this.publish(id);
  }

  private updateDisk(id: string, seen: number) {
    const path = this.path(id), info = this.fileEntry(path);
    const stamp = info && info.size <= MAX_FILE_BYTES ? this.N.fileStamp(path) : null;
    if (stamp === null) { this.deleteDisk(id); return; }
    const old = this.disk.get(id);
    if (old?.stamp === stamp) { old.seen = seen; return; }
    const text = this.readDisk(path);
    // Cache a known binary file, not an unreadable or concurrently replaced file.
    if (text === undefined || this.N.fileStamp(path) !== stamp) { this.deleteDisk(id); return; }
    const entry = text === null ? null : this.parse(id, text, info!.mtime, info!.size, false);
    if (!!old?.entry !== !!entry) this.diskCount += entry ? 1 : -1;
    this.disk.set(id, { stamp, seen, entry });
    this.projectionChanged = true;
    this.publish(id);
  }
  private *walk(): Generator<void> {
    if (!this.root) return;
    const seen = ++this.pass, dirs = [''];
    while (dirs.length) {
      const rel = dirs.pop()!, dir = rel ? this.path(rel) : this.root;
      if (!this.canonical(dir) || this.N.lstat(dir)?.kind !== 'dir') { yield; continue; }
      let entries: ReturnType<EdNatives['readDir']>;
      try { entries = this.N.readDir(dir); }
      catch { yield; continue; }
      yield;
      for (const [name, isDir] of entries) {
        if (this.safeSegment(name)) {
          const id = rel ? rel + '/' + name : name;
          if (isDir) { if (!this.ignored(id, true)) dirs.push(id); }
          else if (NOTE_EXT.test(name) && !this.ignored(id, false)) this.updateDisk(id, seen);
        }
        yield;
      }
    }
    for (const [id, entry] of this.disk) {
      if (entry.seen !== seen) this.deleteDisk(id);
      yield;
    }
  }
  private bufferId(b: EdBuffer) {
    if (!b.modified || !b.file || b.shared || b.minibuf || b.directory || b.mode === 'special-mode') return null;
    const id = this.absoluteId(b.file);
    if (!id || !this.indexable(id)) return null;
    const path = this.path(id), info = this.N.lstat(path);
    // A new unsaved note is allowed when its parent exists. No links, devices or directories are overlays.
    if (info && info.kind !== 'file') return null;
    const real = this.canonical(path);
    return real && this.under(real, this.root);
  }
  private updateBuffers() {
    if (!this.root) return;
    const old = this.overlays;
    const next = new Map<string, BufferNote>();
    for (const b of this.Ed.E.buffers) {
      const id = this.bufferId(b);
      if (!id || next.has(id)) continue;
      const binary = !!b.fileFormat?.binary;
      const prev = old.get(id);
      if (prev && prev.buffer === b && prev.ver === b.ver && prev.binary === binary) { next.set(id, prev); continue; }
      let entry: IndexEntry | null = null;
      if (!binary && b.rope.length <= MAX_FILE_BYTES) {
        const text = b.text;
        const size = bufferSize(text);
        if (size <= MAX_FILE_BYTES) entry = this.parse(id, text, -1, size, true);
      }
      next.set(id, { buffer: b, ver: b.ver, binary, entry });
    }
    this.overlays = next;
    for (const id of old.keys()) if (!next.has(id)) { this.updateDisk(id, this.pass); this.publish(id); }
    for (const [id, note] of next) if (note !== old.get(id)) this.publish(id);
  }
  // An explicit query must see changes made since the previous timer tick, including new files.
  refresh(rebuild = false) {
    this.configure(rebuild);
    this.scan = null;
    this.updateBuffers();
    for (const _ of this.walk()) { /* drain the fresh sweep */ }
    this.flush();
    this.completedScan();
  }

  boardRoot(create = false) {
    this.configure(false);
    if (!this.root && create && this.dir && this.N.pathAbsent(this.dir)) {
      this.N.mkdirs(this.dir, 0o700);
      this.configure(false);
    }
    return this.root || this.dir;
  }

  boardHasDirectory() { return !!this.root; }
  boardGrammar() { return this.grammar; }

  boardPath(raw: unknown, create: boolean) {
    const bad = (message: string): never => { throw Object.assign(new Error(message), { code: 'bad_request' }); };
    if (typeof raw !== 'string' || !raw) return bad('path is required');
    const id = this.slashes(raw), parts = id.split('/');
    if (id.startsWith('~') || id.startsWith('name:') || parts.some(p => !p || p === '.' || p === '..' ||
        /[\0\ud800-\udfff]/u.test(p) || this.windows && (/[:]/.test(p) || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))))
      return bad(`bad relative path ${JSON.stringify(raw)}`);
    if (!NOTE_EXT.test(id)) return bad('a note path must end in .md');
    const root = this.boardRoot(create);
    if (!this.root) return null;
    let path = root;
    for (let i = 0; i < parts.length; i++) {
      path = this.H.join(path, parts[i]);
      const leaf = i === parts.length - 1;
      if (this.N.pathAbsent(path)) {
        if (leaf) break;
        if (!create) return null;
        this.N.mkdirs(path, 0o700);
      }
      if (this.N.lstat(path)?.kind !== (leaf ? 'file' : 'dir') || this.canonical(path) === null)
        return bad(`${id} is not a regular path in the notes directory`);
    }
    return { id, path, root };
  }
  poll() {
    if (!this.scan) {
      this.configure(false);
      this.updateBuffers();
      this.scan = this.walk();
    }
    const until = performance.now() + SLICE_MS;
    for (let n = 0; n < SLICE_ENTRIES && performance.now() < until; n++) {
      if (this.scan.next().done) { this.scan = null; break; }
    }
    this.flush();
    if (!this.scan) this.completedScan();
    setTimeout(() => this.poll(), this.scan ? 15 : POLL_MS);
  }

  override fileIdOf(x: unknown) {
    if (typeof x === 'string' && this.absolute(x)) return super.fileIdOf(this.absoluteId(x));
    return super.fileIdOf(x);
  }
  grepFiles(): GrepFile[] {
    return this.derived().ids.map(id => {
      const b = this.overlays.get(id)?.buffer;
      return b ? { id, text: b.text } : { id, file: id };
    });
  }
  private text(id: string) {
    const overlay = this.overlays.get(id);
    if (overlay) return overlay.entry && this.bufferId(overlay.buffer) === id ? overlay.buffer.text : null;
    const path = this.path(id);
    return this.fileEntry(path) ? this.readDisk(path) ?? null : null;
  }
  grep(source: string, flags: string | null, allows?: (file: string) => boolean) {
    const job = this.grepJob(source, flags);
    if (allows) job.files = job.files.filter(({ id }) => allows(this.path(id)));
    return grepNotes(job, this.grammar, id => this.text(id));
  }
  mentions(file: unknown) {
    const job = this.mentionsJob(file);
    return job ? grepNotes(job, this.grammar, id => this.text(id)) : [];
  }
  location(id: string | null, line = 1): [string, number] | false {
    if (!id || !this.files.has(id)) return false;
    const path = this.path(id);
    const safe = this.overlays.has(id) ? this.bufferId(this.overlays.get(id)!.buffer) === id : this.fileEntry(path) !== null;
    return safe ? [path, line] : false;
  }
  private preview(location: [string, number] | false, text: string): [string, number, string] | false {
    return location ? [location[0], location[1], text.length > 90 ? text.slice(0, 88) + '…' : text] : false;
  }
  reference(addr: string): [string, number, string] | false {
    const anchor = /^(?:([^#›¶"]+?)#\^?|\^)([\w-]+)$/.exec(addr);
    if (anchor) {
      const label = anchor[2].toLowerCase(), ids = this.derived().byAnchor.get(label);
      if (!ids) return false;
      let id = anchor[1] ? this.fileIdOf(anchor[1].trim()) : null;
      if (!anchor[1]) for (const cand of ids) if (!id || cand.length < id.length || cand.length === id.length && cand < id) id = cand;
      if (!id || !ids.has(id)) return false;
      const block = this.files.get(id)!.rec.blocks.find(b => b.id.slice(id.length + 2).toLowerCase() === label);
      return block ? this.preview(this.location(id, block.line), block.title || this.files.get(id)!.rec.file.title || addr) : false;
    }
    if (!/[›¶"]/.test(addr)) {
      const id = this.fileIdOf(addr);
      return id ? this.preview(this.location(id), this.files.get(id)!.rec.file.title ?? addr) : false;
    }
    const { L } = this;
    const parsed = L.call('parse-address', [addr]);
    if (!L.truthy(parsed)) return false;
    const name = L.call('address-name', [parsed]);
    if (typeof name !== 'string') return false;
    const prefix = name.toLowerCase();
    const id = this.fileIdOf(name) ?? this.derived().ids.find(i => {
      const f = this.files.get(i)!.rec.file;
      return (f.title?.toLowerCase().startsWith(prefix) || f.aliases.some(a => a.toLowerCase().startsWith(prefix)));
    });
    if (!id) return false;
    const text = this.text(id);
    if (text === null) return false;
    const result = L.call('resolve-address', [addr, L.listOf([new L.Pair(name, text)])]);
    if (!(result instanceof L.Pair)) return false;
    const pos = Number(result.cdr);
    let line = 1, start = 0, end = text.indexOf('\n');
    while (end >= 0 && end < pos) { line++; start = end + 1; end = text.indexOf('\n', start); }
    const row = text.slice(start, end < 0 ? undefined : end);
    const title = (this.grammar.mdHeading.exec(row)?.[2] ?? this.grammar.listItem.exec(row)?.[3] ?? row)
      .replace(this.grammar.anchor, '').trim();
    return this.preview(this.location(id, line), title || this.files.get(id)!.rec.file.title || addr);
  }
}

export function installStandaloneNotes() {
  const { L, EdNativeHost: H } = globalThis;
  L.set('notes-directory', H.resolve(H.env('EDWIN_NOTES_DIR') || '~/notes'));
  const notes = new StandaloneNotes();
  installNotesPrimitives(L, notes, {
    refresh: () => notes.refresh(), rebuild: () => notes.refresh(true),
    grep: (source, flags) => notes.grep(source, flags), unlinkedMentions: file => notes.mentions(file),
  });
  L.D('%local-notes-refresh', '', 'Refresh the local Markdown notes index.', () => { notes.refresh(); return false; });
  L.D('%local-notes-candidates', '[fresh]', 'Local note titles and aliases; FRESH synchronizes the index first.', ([fresh]) => {
    if (!L.absent(fresh)) notes.refresh();
    return L.listOf(notes.find(''));
  });
  L.D('%local-notes-path', 'target', 'Absolute file path of the local note named by TARGET, or #f.', ([target]) => {
    notes.refresh();
    const location = notes.location(notes.fileIdOf(target));
    return location ? location[0] : false;
  });
  L.D('%local-note-id-location', 'id', 'Local location of a Markdown note ID, as #(path line), or #f.', ([id]) => {
    if (typeof id !== 'string') return false;
    notes.refresh();
    const loc = notes.derived().byNoteId.get(id);
    return loc ? notes.location(loc.path, loc.line) : false;
  });
  L.D('%local-notes-reference', 'address [fresh]', 'Local ADDRESS as #(path line preview), or #f. FRESH synchronizes the index first.', ([address, fresh]) => {
    if (typeof address !== 'string') return false;
    if (!L.absent(fresh)) notes.refresh();
    return notes.reference(address.trim());
  });
  L.call('%install-local-note-commands', []);
  setTimeout(() => notes.poll(), 0);
  return notes;
}
