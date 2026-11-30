/* The Markdown index and its Scheme API, shared by native Edwin and edwind. */
import { MARKDOWN_REF } from './notes-parse.mts';
import type { BlockRec, CardRec, FileRec, GrepFile, GrepHit, GrepJob, HeadingRec, LinkRec, ParseResult, RawGrammar, TaskRec } from './notes-parse.mts';
import type { Lisp, SchemeValue } from '../server/main.mts';

const byPath = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const GREP_MAX = 5000;
/* The shorter path wins an ambiguity (R11.3), then the lexicographically smaller. */
const shortest = (ids: Iterable<string>) => [...ids].sort((a, b) => a.length - b.length || byPath(a, b))[0];
const stripExt = (p: string) => p.replace(/\.[^./]+$/, '');
export const publicTask = (t: TaskRec): PublicTask => { const { endLine, ...rest } = t; return rest; };
const publicFile = (f: FileRec): PublicFile => { const { noteId, ...rest } = f; return rest; };
const publicHeading = (h: HeadingRec): PublicHeading => { const { noteId, ...rest } = h; return rest; };

/* The records as the index serves them (§11.3): without the parser's internal fields. */
export type PublicTask = Omit<TaskRec, 'endLine'>;
export type PublicFile = Omit<FileRec, 'noteId'>;
export type PublicHeading = Omit<HeadingRec, 'noteId'>;
export type NodeRow = PublicFile | PublicHeading | BlockRec;
/* One file of the index (and of the snapshot): the parse and the disk state it was made from. */
export interface IndexEntry { id: string; mtimeMs: number; size: number; rec: ParseResult; fromBuffer: boolean }
export interface AmbiguousLink { src: string; srcFile: string; dst: string; line: number; candidates: string[]; chosen: string }
/* The derived views of the index (derived()). */
interface NoteLocation { path: string; line: number }
export interface Derived {
  ids: string[];
  files: Record<string, { title: string | null; path: string }>;
  nodes: NodeRow[]; tasks: PublicTask[]; cards: CardRec[]; links: LinkRec[];
  backlinks: Record<string, number>; outlinks: Record<string, number>;
  ambiguous: AmbiguousLink[];
  resolveName: (name: string) => string | null;
  byAnchor: Map<string, Set<string>>;
  byNoteId: Map<string, NoteLocation>;
}
/* The fields of a row that notes-query filters on: every kind of row has some of them. */
export interface QueryRow {
  kind?: string; tags?: string[]; title?: string | null; body?: string; prompt?: string; front?: string; back?: string; text?: string;
  dst?: string; path?: string; srcFile?: string; kw?: string; deadline?: string | null; scheduled?: string | null;
}
export type QueryFilters = Record<string, unknown>;

export abstract class NotesIndex {
  readonly files = new Map<string, IndexEntry>();
  gen = 0;
  cache: Derived | null = null;
  private readonly resolveAbsoluteLink: (target: string) => string | null;
  private readonly normalizeRelativeLink: (source: string, target: string) => [string, string];
  constructor(resolveAbsoluteLink: NotesIndex['resolveAbsoluteLink'], normalizeRelativeLink: NotesIndex['normalizeRelativeLink']) {
    this.resolveAbsoluteLink = resolveAbsoluteLink;
    this.normalizeRelativeLink = normalizeRelativeLink;
  }

  changed() { this.gen++; this.cache = null; }
  abstract grepFiles(): GrepFile[];

  /* The derived views: link resolution (R11.3), backlinks, the row lists of §11.3. */
  derived() {
    if (this.cache) return this.cache;
    const ids = [...this.files.keys()].sort(byPath);
    const byTitle = new Map<string, Set<string>>(), byAlias = new Map<string, Set<string>>(), byPathNoExt = new Map<string, string>(), byAnchor = new Map<string, Set<string>>(), byNoteId = new Map<string, NoteLocation>();
    const add = (m: Map<string, Set<string>>, k: string | null, v: string) => { if (!k) return; k = k.toLowerCase(); let s = m.get(k); if (!s) { s = new Set(); m.set(k, s); } s.add(v); };
    const addNote = (noteId: string | null, path: string, line: number) => {
      if (!noteId) return;
      const old = byNoteId.get(noteId);
      if (!old || path.length < old.path.length) byNoteId.set(noteId, { path, line });
    };
    for (const id of ids) {
      const { rec } = this.files.get(id)!, f = rec.file;
      add(byTitle, f.title, id);
      for (const a of f.aliases) add(byAlias, a, id);
      byPathNoExt.set(stripExt(id).toLowerCase(), id);
      addNote(f.noteId, id, 1);
      for (const h of rec.headings) addNote(h.noteId, id, h.line);
      for (const b of rec.blocks) { const an = b.id.slice(b.id.lastIndexOf('#^') + 2); add(byAnchor, an, id); }
    }
    const ambiguous: AmbiguousLink[] = [];
    const pick = (set: Set<string> | undefined, link: LinkRec | null): string | null => {
      if (!set || !set.size) return null;
      if (set.size === 1) return [...set][0];
      const chosen = shortest(set);
      if (link) ambiguous.push({ src: link.src, srcFile: link.srcFile, dst: link.dst, line: link.line, candidates: [...set].sort(byPath), chosen });
      return chosen;
    };
    /* R11.3: a title, an alias, or the path without its extension, case-insensitively. */
    const resolveName = (name: string, link: LinkRec | null) => {
      const k = name.toLowerCase().replace(/^\.\//, '');
      const set = new Set<string>();
      for (const m of [byTitle, byAlias]) for (const id of m.get(k) || []) set.add(id);
      const p = byPathNoExt.get(k); if (p) set.add(p);
      return pick(set, link);
    };
    const resolveLink = (l: LinkRec): string | null => {
      const t = l.dst;
      switch (l.kind) {
        case 'url': return null;
        case 'brain': {
          const ref = MARKDOWN_REF.exec(t);
          return ref ? byNoteId.get(ref[1])?.path ?? null : null;
        }
        case 'file': {
          let rel = t.split('#', 1)[0];
          if (!rel) return l.srcFile;
          try { rel = decodeURIComponent(rel); } catch (e) { return null; }
          if (rel.startsWith('/') || /^[a-z]:[\\/]/i.test(rel)) {
            const id = this.resolveAbsoluteLink(rel);
            if (id === null) return null;
            return this.files.has(id) ? id : resolveName(stripExt(id), l);
          }
          for (const c of this.normalizeRelativeLink(l.srcFile, rel)) { if (this.files.has(c)) return c; const p = byPathNoExt.get(stripExt(c).toLowerCase()); if (p) return p; }
          return resolveName(stripExt(rel), l);
        }
        case 'ref': {
          if (t.startsWith('^')) return pick(byAnchor.get(t.slice(1).toLowerCase()), l);
          const name = t.split(' › ')[0].split('#')[0].trim();
          return name ? resolveName(name, l) : l.srcFile;
        }
        default: {
          const name = t.split('#')[0].split('|')[0].trim();
          return name ? resolveName(name, l) : l.srcFile;
        }
      }
    };
    const links: LinkRec[] = [], backlinks: Record<string, number> = {}, outlinks: Record<string, number> = {}, files: Derived['files'] = {}, nodes: NodeRow[] = [], tasks: PublicTask[] = [], cards: CardRec[] = [];
    for (const id of ids) {
      const { rec } = this.files.get(id)!;
      files[id] = { title: rec.file.title, path: id };
      nodes.push(publicFile(rec.file));
      for (const r of [...rec.headings.map(publicHeading), ...rec.blocks].sort((a, b) => a.line - b.line || (a.kind === 'heading' ? -1 : 1))) nodes.push(r);
      for (const t of rec.tasks) tasks.push(publicTask(t));
      for (const c of rec.cards) cards.push(c);
      for (const l0 of rec.links) {
        const l = { ...l0, dstFile: resolveLink(l0) };
        links.push(l);
        if (l.dstFile && l.dstFile !== l.srcFile) { backlinks[l.dstFile] = (backlinks[l.dstFile] || 0) + 1; outlinks[l.srcFile] = (outlinks[l.srcFile] || 0) + 1; }
      }
    }
    this.cache = { ids, files, nodes, tasks, cards, links, backlinks, outlinks, ambiguous, resolveName: (n: string) => resolveName(n, null), byAnchor, byNoteId };
    return this.cache;
  }
  /* The file id named by X: an id, a path without extension, a title or an alias. */
  fileIdOf(x: unknown): string | null {
    if (typeof x !== 'string' || !x) return null;
    const id = x.replace(/^\.\//, '');
    if (this.files.has(id)) return id;
    if (id.startsWith('/') || /^[a-z]:[\\/]/i.test(id)) {
      const local = this.resolveAbsoluteLink(id);
      return local !== null && this.files.has(local) ? local : null;
    }
    return this.derived().resolveName(id);
  }

  query(f: QueryFilters): QueryRow[] {
    const d = this.derived();
    let rows: QueryRow[];
    const kind = f.kind;
    if (kind === 'task' || f['task-kw'] !== undefined || f['due-before'] !== undefined) rows = d.tasks;
    else if (kind === 'card') rows = d.cards;
    else if (kind === 'link') rows = d.links;
    else rows = kind ? d.nodes.filter(r => r.kind === kind) : d.nodes;
    if (f.tag) { const tag = String(f.tag).replace(/^#/, '').toLowerCase(); rows = rows.filter(r => (r.tags || []).some(t => t.toLowerCase() === tag)); }
    if (f.text) { const q = String(f.text).toLowerCase(); rows = rows.filter(r => [r.title, r.body, r.prompt, r.front, r.back, r.text, r.dst].some(s => typeof s === 'string' && s.toLowerCase().includes(q))); }
    if (f.path) { const p = String(f.path).replace(/\/$/, ''); rows = rows.filter(r => { const rp = r.path || r.srcFile || ''; return !p || rp === p || rp.startsWith(p + '/'); }); }
    if (f['linked-from']) { const src = this.fileIdOf(f['linked-from']); const set = new Set(d.links.filter(l => l.srcFile === src && l.dstFile).map(l => l.dstFile)); rows = rows.filter(r => set.has((r.path || r.srcFile)!)); }
    if (f['linked-to']) { const dst = this.fileIdOf(f['linked-to']); const set = new Set(d.links.filter(l => l.dstFile === dst && l.srcFile !== dst).map(l => l.srcFile)); rows = rows.filter(r => set.has((r.path || r.srcFile)!)); }
    if (f['task-kw']) { const kws = Array.isArray(f['task-kw']) ? f['task-kw'] : [f['task-kw']]; rows = rows.filter(r => kws.includes(r.kw)); }
    if (f['due-before']) { const day = String(f['due-before']); rows = rows.filter(r => (r.deadline && r.deadline < day) || (r.scheduled && r.scheduled < day)); }
    return rows;
  }
  backlinks(x: unknown): LinkRec[] {
    const id = this.fileIdOf(x);
    if (!id) return [];
    return this.derived().links.filter(l => l.dstFile === id && l.srcFile !== id);
  }
  /* Titles and aliases (completion candidates), optionally those containing PREFIX. */
  find(prefix: unknown): string[] {
    const out: string[] = [];
    for (const id of this.derived().ids) { const f = this.files.get(id)!.rec.file; out.push(f.title!); for (const a of f.aliases) out.push(a); }
    const uniq = [...new Set(out)].sort((a, b) => a.localeCompare(b));
    if (!prefix) return uniq;
    const q = String(prefix).toLowerCase();
    return uniq.filter(t => t.toLowerCase().includes(q));
  }

  /* The grep job for SOURCE: {files, source, flags, excludeLinks, max}; a bad pattern fails here, on this thread. */
  grepJob(source: unknown, flags: string | null | undefined, { excludeLinks = false, max = GREP_MAX, exclude = null }: { excludeLinks?: boolean; max?: number; exclude?: string | null } = {}): GrepJob {
    if (typeof source !== 'string') throw new Error('notes-grep: a regexp source string is required');
    if (flags === undefined || flags === null) flags = /[A-Z]/.test(source.replace(/\\./g, '')) ? '' : 'i';
    new RegExp(source, flags.replace('g', ''));
    const files = this.grepFiles().filter(f => f.id !== exclude);
    return { t: 'grep', files, source, flags, excludeLinks, max };
  }

  mentionsJob(x: unknown): GrepJob | null {
    const id = this.fileIdOf(x);
    if (!id) return null;
    const f = this.files.get(id)!.rec.file;
    const names = [f.title, ...f.aliases].filter(Boolean).map(s => s!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!names.length) return null;
    const source = `(?<![\\p{L}\\p{N}_])(?:${names.join('|')})(?![\\p{L}\\p{N}_])`;
    return this.grepJob(source, 'iu', { excludeLinks: true, exclude: id });
  }
}

export function loadNotesGrammar(L: Lisp): RawGrammar {
  const g: RawGrammar = Object.create(null);
  for (const p of L.arr(L.call('notes-grammar', []))) {
    if (!(p instanceof L.Pair) || !(p.car instanceof L.Sym)) throw new Error('notes-grammar: not an alist');
    g[p.car.name] = p.cdr instanceof L.Pair || p.cdr === L.NIL ? L.arr(p.cdr) : p.cdr;
  }
  return g;
}

interface NotesPrimitives {
  rebuild(): void;
  refresh?(): void;
  grep(source: string, flags: string | null): GrepHit[];
  grepAsync?(source: string, flags: string | null): Promise<GrepHit[]>;
  unlinkedMentions(file: unknown): GrepHit[];
  unlinkedMentionsAsync?(file: unknown): Promise<GrepHit[]>;
}

export function installNotesPrimitives(L: Lisp, index: NotesIndex, host: NotesPrimitives) {
  const { S } = L;
  const def = (name: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue) => {
    const f = L.D(name, args, doc, (a: SchemeValue[]) => { if (name !== 'notes-rebuild') host.refresh?.(); return fn(a); });
    if (!host.refresh) f.where = 'server';
    return f;
  };
  const toScm = (v: unknown): SchemeValue => {
    if (v === null || v === undefined) return false;
    if (Array.isArray(v)) return S.listOf(v.map(toScm));
    if (typeof v === 'object') return S.listOf(Object.entries(v).map(([k, x]) => new S.Pair(S.intern(k), toScm(x))));
    return v as SchemeValue;
  };
  const fromScm = (v: SchemeValue): unknown => {
    if (v === false || v === undefined) return null;
    if (v instanceof S.Sym) return v.name;
    if (v instanceof S.Pair || v === S.NIL) return S.arr(v).map(fromScm);
    return v;
  };
  const filtersOf = (args: SchemeValue[]): QueryFilters => {
    const out: QueryFilters = Object.create(null);
    for (let i = 0; i < args.length; i += 2) {
      const a = args[i];
      if (!(a instanceof S.Sym) || !a.name.startsWith(':') || a.name.length < 2 || i + 1 === args.length)
        throw new S.SchemeError('wrong-type-argument', `notes-query: expected a keyword and value, got ${S.write(a)}`, [a]);
      out[a.name.slice(1)] = fromScm(args[i + 1]);
    }
    return out;
  };
  const list = (rows: object[]) => S.listOf(rows.map(toScm));
    def('notes-query', '. filters', 'Rows of the notes index matching the keyword FILTERS :kind :tag :text :path :linked-from :linked-to :task-kw :due-before, as alists.', (args) => list(index.query(filtersOf(args))));
    def('notes-backlinks', 'file', 'The links into FILE (an id, a path without extension, a title or an alias), as alists.', ([x]) => list(index.backlinks(x)));
    def('notes-file', 'id', 'The file record of ID (an id, a title or an alias), or #f.', ([x]) => { const id = index.fileIdOf(x); return id ? toScm(publicFile(index.files.get(id)!.rec.file)) : false; });
    def('notes-tasks', '. filters', 'The tasks of the index, with the keyword FILTERS of notes-query.', (args) => list(index.query({ ...filtersOf(args), kind: 'task' })));
    def('notes-cards', '[deck]', 'The flashcards of DECK, or all of them.', ([deck]) => list(index.derived().cards.filter(c => !deck || deck === false || c.deck === deck)));
    def('notes-rebuild', '', 'Rebuild the notes index; notes-generation changes when it is done.', () => { host.rebuild(); return true; });
    def('notes-find', '[text]', 'Titles and aliases of the notes, those containing TEXT when given: the candidates of a completing read.', ([q]) => S.listOf(index.find(q === undefined || q === false ? '' : String(q))));
    const mentions = def('unlinked-mentions', 'file', "Mentions of FILE's title or aliases in other notes that are not links, as #(path line column text).", ([x]) => S.listOf(host.unlinkedMentions(x)));
    const flagsOf = (flags: SchemeValue) => L.absent(flags) ? null : String(flags);
    const search = def('notes-grep', 'regexp [flags]', 'Search every note for REGEXP (JavaScript source and FLAGS, smart case without FLAGS). Return a list of #(path line column text).', ([re, flags]) => S.listOf(host.grep(String(re), flagsOf(flags))));
    if (host.unlinkedMentionsAsync) mentions.gen = function* ([x]: SchemeValue[]) {
      return S.listOf((yield new S.Block(host.unlinkedMentionsAsync!(x), 'the notes worker')) as GrepHit[]);
    };
    if (host.grepAsync) search.gen = function* ([re, flags]: SchemeValue[]) {
      return S.listOf((yield new S.Block(host.grepAsync!(String(re), flagsOf(flags)), 'the notes worker')) as GrepHit[]);
    };
    def('notes-ambiguous-links', '', 'Links whose target names several files, each with its candidates and the chosen (shortest) path.', () => list(index.derived().ambiguous));
}
