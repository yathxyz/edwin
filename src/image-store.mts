// A Scheme image journal, independent of the editor process that replays it.
import type { By } from '../server/proto.mts';
import type { Lisp, SchemeValue } from '../server/main.mts';

type Scheme = Lisp['S'];

export interface ImageStorage {
  join(dir: string, name: string): string;
  read(file: string): string | null;
  append(file: string, text: string): void;
  replace(file: string, text: string): void;
  archive(file: string, destination: string): void;
  remove(file: string): void;
  list(dir: string): string[];
  exists(file: string): boolean;
  mkdir(dir: string): void;
  bytes(text: string): number;
  hash(text: string): string;
  epoch(): string;
}

export interface ImageOptions {
  entryBytes: number;
  compactEntries: number;
  compactBytes: number;
  keep: number;
}

export function imageOptions(env: (key: string) => string | null | undefined): ImageOptions {
  const number = (key: string, fallback: number) => {
    const value = Number(env(key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    entryBytes: number('EDWIND_IMAGE_ENTRY_BYTES', 1 << 20),
    compactEntries: number('EDWIND_IMAGE_COMPACT_ENTRIES', 10_000),
    compactBytes: number('EDWIND_IMAGE_COMPACT_BYTES', 16 << 20),
    keep: number('EDWIND_IMAGE_GENERATIONS', 32),
  };
}

export const GENERATIONS_DIR = 'generations';
export const LOG_BUFFER = '*image-log*';
export const SERVER_BY: By = { kind: 'server' };
/* One {t:"form"} line of image.jsonl; `failed` is set in memory by a replay failure and never written. */
export interface ImageEntry { t: 'form'; gen: number; at: number; by: By; form: string; build?: string; failed?: { error: string; at: number } }
/* The definitional heads of R4.14, plus the E2 forms of R4.16–R4.18 and declare-definitional itself (so a
   declaration made at run time is logged and reaches every runtime). */
export const HEADS = ['define', 'define-command', 'define-record-type', 'define-syntax', 'define-macro', 'define-minor-mode', 'define-derived-mode', 'defvar', 'defvar-local', 'defcustom', 'defface', 'set!', 'setq', 'setq-default', 'add-hook!', 'remove-hook!', 'advice-add', 'advice-remove', 'define-key', 'keymap-set', 'global-set-key', 'evil-define-key', 'evil-ex-define-cmd', 'define-snippet', 'ai-chat-make-preset', 'ai-chat-define-marker', 'put', 'provide', 'require', 'defvar-shared', 'on-server', 'on-frames', 'declare-definitional'];
/* Heads whose second element names what they define: a later entry with the same name supersedes an earlier
   one at compaction. Every other head (set!, define-key, add-hook!, on-server, ...) is keyed by its whole form. */
const NAMED = new Set(['define', 'define-command', 'define-record-type', 'define-syntax', 'define-macro', 'define-minor-mode', 'define-derived-mode', 'defvar', 'defvar-local', 'defvar-shared', 'defcustom', 'defface', 'define-snippet', 'evil-ex-define-cmd']);
/* The origin shown in image-log and the Q2 banner. */
export const originOf = (by: By | null | undefined): string => {
  if (!by || !by.kind) return 'server';
  if (by.kind === 'cli') return by.session ? 'cli:' + by.session : 'cli@' + (by.device || '?');
  if (by.kind === 'frame' || by.kind === 'web') return by.kind + '@' + (by.device || by.cid || '?');
  if (by.kind === 'agent' && by.agent) return by.agent;
  return by.kind;
};
/* The lines of a log file: the epoch (with its generation floor) and the well-formed form entries. */
export function parseLog(text: string): { epoch: string | null; floor: number; entries: ImageEntry[]; bytes: number } {
  let epoch: string | null = null, floor = 0, bytes = 0;
  const entries: ImageEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o: any; try { o = JSON.parse(line); } catch (e) { continue; } // a torn last line; any: a parsed line, checked field by field
    if (!o || typeof o !== 'object') continue;
    if (o.t === 'epoch') {
      if (typeof o.epoch === 'string') epoch = o.epoch;
      if (Number.isSafeInteger(o.gen)) floor = Math.max(floor, o.gen);
      continue;
    }
    if (o.t === 'form' && Number.isSafeInteger(o.gen) && o.gen > 0 && Number.isFinite(o.at) && typeof o.form === 'string') {
      entries.push({ t: 'form', gen: o.gen, at: o.at, by: o.by, form: o.form, ...(typeof o.build === 'string' ? { build: o.build } : {}) });
      bytes += line.length + 1;
    }
  }
  return { epoch, floor, entries, bytes };
}
/* One generation (a copy of the log) as index.jsonl lists it. */
export interface Generation { id: number; gen: number; epoch: string | null; entries: number; bytes: number; sha256: string; build: string | null; at: number; origin: string; label: string | null; reason: string }
const stamp = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
/* A server command's JSON result as a Scheme value for %image-command: objects become alists. */
export function resultToScheme(S: Scheme, j: unknown): SchemeValue {
  if (j === null || j === undefined) return false;
  if (Array.isArray(j)) return S.listOf(j.map(x => resultToScheme(S, x)));
  if (typeof j === 'object') return S.listOf(Object.entries(j).map(([k, v]) => S.cons(S.intern(k), resultToScheme(S, v))));
  if (typeof j === 'number' && Number.isInteger(j)) return BigInt(j);
  return j;
}
/* A Scheme argument of %image-command as JSON (symbols become strings, alists stay lists). */
export function argToJSON(S: Scheme, x: SchemeValue): unknown {
  if (x instanceof S.Sym) return x.name;
  if (typeof x === 'bigint') return Number(x);
  if (x === S.NIL) return [];
  if (x instanceof S.Pair) return S.arr(x).map((y: SchemeValue) => argToJSON(S, y));
  if (x === undefined) return null;
  return x;
}

export function definitional(S: Scheme, heads: Set<string>, form: SchemeValue): boolean {
  if (!(form instanceof S.Pair) || !(form.car instanceof S.Sym)) return false;
  const head = form.car.name;
  if (head === 'begin' || head === 'progn') {
    let tail = form.cdr, n = 0;
    while (tail instanceof S.Pair) {
      if (!definitional(S, heads, tail.car)) return false;
      tail = tail.cdr; n++;
    }
    return tail === S.NIL && n > 0;
  }
  if (!heads.has(head)) return false;
  if (head === 'set!' || head === 'setq') return form.cdr instanceof S.Pair && form.cdr.car instanceof S.Sym;
  return true;
}

export function definitionKey(S: Scheme, text: string): string {
  try {
    const form = S.read(text);
    if (form instanceof S.Pair && form.car instanceof S.Sym && NAMED.has(form.car.name) && form.cdr instanceof S.Pair) {
      let n = form.cdr.car;
      if (n instanceof S.Pair) n = n.car;
      if (n instanceof S.Sym) return `${form.car.name} ${n.name}`;
    }
  } catch { /* keyed by text */ }
  return text;
}

export class ImageStore {
  entries: ImageEntry[] = [];
  gen = 0;
  epoch: string | null = null;
  bytes = 0;
  heads = new Set(HEADS);
  safeFloor = 0;
  private autoFloor = { entries: 0, bytes: 0 };
  readonly dir: string;
  readonly file: string;
  readonly genDir: string;
  private readonly index: string;
  protected readonly io: ImageStorage;
  protected readonly options: ImageOptions;
  private readonly hooks: {
    scheme(): Scheme;
    build(): string | null;
    changed(reason: string): void;
    warning(reason: string, error: unknown): void;
  };

  constructor(dir: string, io: ImageStorage, options: ImageOptions, hooks: ImageStore['hooks']) {
    this.dir = dir; this.io = io; this.options = options; this.hooks = hooks;
    this.file = io.join(dir, 'image.jsonl');
    this.genDir = io.join(dir, GENERATIONS_DIR);
    this.index = io.join(this.genDir, 'index.jsonl');
  }

  load() {
    const text = this.io.read(this.file) ?? '', parsed = parseLog(text);
    this.epoch = parsed.epoch; this.entries = parsed.entries; this.bytes = parsed.bytes;
    this.gen = this.entries.reduce((gen, entry) => Math.max(gen, entry.gen), parsed.floor);
    if (text && !text.endsWith('\n')) {
      // Start the next append on a fresh line. Drop only the interrupted (invalid JSON) tail.
      const start = text.lastIndexOf('\n') + 1;
      try { JSON.parse(text.slice(start)); }
      catch { this.io.replace(this.file, text.slice(0, start)); return; }
      this.io.append(this.file, '\n');
    }
  }

  ensureEpoch(make: () => string = () => this.io.epoch()): string {
    if (this.epoch) return this.epoch;
    const epoch = make();
    this.io.append(this.file, JSON.stringify({ t: 'epoch', epoch, at: Date.now() }) + '\n');
    return this.epoch = epoch;
  }

  append(form: string, by: By): ImageEntry {
    const build = this.hooks.build();
    const entry: ImageEntry = { t: 'form', gen: this.gen + 1, at: Date.now(), by, form, ...(build ? { build } : {}) };
    const line = JSON.stringify(entry) + '\n';
    this.io.append(this.file, line);
    this.entries.push(entry); this.gen = entry.gen; this.bytes += line.length;
    return entry;
  }

  after(gen: number): ImageEntry[] { return this.entries.filter(e => e.gen > gen); }
  isDefinitional(form: SchemeValue): boolean { return definitional(this.hooks.scheme(), this.heads, form); }
  keyOf(text: string): string { return definitionKey(this.hooks.scheme(), text); }
  nameOf(text: string): string | null { const k = this.keyOf(text); return k === text ? null : k.slice(k.indexOf(' ') + 1); }

  serialize(): string {
    const lines = [JSON.stringify({ t: 'epoch', epoch: this.epoch, at: Date.now(), gen: this.gen })];
    for (const e of this.entries) lines.push(JSON.stringify({ t: 'form', gen: e.gen, at: e.at, by: e.by, form: e.form, ...(e.build ? { build: e.build } : {}) }));
    return lines.join('\n') + '\n';
  }

  private changeEpoch(reason: string) {
    this.epoch = this.io.epoch();
    const text = this.serialize();
    this.io.replace(this.file, text);
    this.bytes = text.length - text.indexOf('\n') - 1;
    this.hooks.changed(reason);
  }

  genFile(id: number) { return this.io.join(this.genDir, `${id}.jsonl`); }
  contentHash(entries: ImageEntry[] = this.entries): string { return this.io.hash(entries.map(e => e.form).join('\n\u0000')); }
  private readIndex() {
    const rows: (Generation & { drop?: boolean })[] = [];
    for (const line of (this.io.read(this.index) ?? '').split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row && Number.isSafeInteger(row.id) && row.id > 0 && typeof row.sha256 === 'string') rows.push(row);
      } catch { /* torn record */ }
    }
    return rows;
  }

  generations(): Generation[] {
    const kept = new Map<number, Generation>();
    for (const row of this.readIndex()) {
      if (row.drop) kept.delete(row.id);
      else if (this.io.exists(this.genFile(row.id))) kept.set(row.id, row);
    }
    return [...kept.values()];
  }

  checkpoint({ label = null, reason = 'checkpoint', by = SERVER_BY }: { label?: string | null; reason?: string; by?: By } = {}): { generation: Generation; made: boolean } {
    const gens = this.generations(), sha = this.contentHash();
    const same = gens.findLast(g => g.sha256 === sha);
    if (same && !label) return { generation: same, made: false };
    let id = this.readIndex().reduce((n, row) => Math.max(n, row.id), 0);
    for (const file of this.io.list(this.genDir)) {
      const m = /^(\d+)\.jsonl$/.exec(file);
      if (m) id = Math.max(id, Number(m[1]));
    }
    id++;
    const text = this.serialize();
    this.io.mkdir(this.genDir);
    this.io.replace(this.genFile(id), text);
    const g: Generation = { id, gen: this.gen, epoch: this.epoch, entries: this.entries.length, bytes: this.io.bytes(text),
      sha256: sha, build: this.hooks.build(), at: Date.now(), origin: originOf(by), label: label ? String(label).slice(0, 200) : null, reason };
    this.io.append(this.index, JSON.stringify(g) + '\n');
    this.prune([...gens, g], g);
    return { generation: g, made: true };
  }

  private prune(live: Generation[], keep: Generation) {
    while (live.length > Math.max(1, this.options.keep)) {
      let at = live.findIndex(g => !g.label && g !== keep);
      if (at < 0) at = live.findIndex(g => g !== keep);
      const [victim] = live.splice(at, 1);
      this.io.append(this.index, JSON.stringify({ id: victim.id, sha256: victim.sha256, drop: true }) + '\n');
      try { this.io.remove(this.genFile(victim.id)); } catch { /* already gone */ }
    }
    if (this.readIndex().length > 4 * Math.max(live.length, 8))
      this.io.replace(this.index, live.map(g => JSON.stringify(g)).join('\n') + '\n');
  }

  rollback(id: number, by: By = SERVER_BY) {
    if (!this.generations().some(g => g.id === id)) return null;
    const text = this.io.read(this.genFile(id));
    if (text === null) return null;
    const parsed = parseLog(text);
    const before = this.checkpoint({ reason: `before rollback to ${id}`, by }).generation.id;
    this.entries = parsed.entries;
    this.gen = parsed.entries.reduce((n, e) => Math.max(n, e.gen), Math.max(this.gen, parsed.floor));
    this.changeEpoch(`rolled back to generation ${id}`);
    return { id, before, entries: this.entries.length, gen: this.gen, epoch: this.epoch };
  }

  overLimit(): boolean {
    return (this.entries.length > this.options.compactEntries && this.entries.length >= this.autoFloor.entries) ||
      (this.bytes > this.options.compactBytes && this.bytes >= this.autoFloor.bytes);
  }

  compact({ auto = false }: { auto?: boolean } = {}) {
    this.checkpointQuiet(auto ? 'before automatic compaction' : 'before compaction');
    const last = new Map<string, number>();
    for (const e of this.entries) last.set(this.keyOf(e.form), e.gen);
    const before = this.entries.length;
    this.entries = this.entries.filter(e => last.get(this.keyOf(e.form)) === e.gen);
    const dropped = before - this.entries.length;
    this.changeEpoch(auto ? 'compacted automatically' : 'compacted');
    this.autoFloor = { entries: this.entries.length + Math.ceil(this.options.compactEntries / 10),
      bytes: this.bytes + Math.ceil(this.options.compactBytes / 10) };
    return { kept: this.entries.length, dropped, gen: this.gen, epoch: this.epoch, auto };
  }

  reset(reason = 'reset') {
    this.checkpointQuiet(`before ${reason}`);
    const archived = this.io.join(this.dir, `image.${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
    if (this.io.exists(this.file)) this.io.archive(this.file, archived);
    this.entries = []; this.gen = 0; this.safeFloor = 0;
    this.changeEpoch(reason);
    return { archived, gen: 0, epoch: this.epoch };
  }

  saveToInit(configDir: string) {
    const file = this.io.join(configDir, 'init.scm');
    const lines = [`\n;;; image log saved ${stamp(Date.now())} (${this.entries.length} entries)`];
    let saved = 0;
    for (const e of this.entries) {
      lines.push(`;; gen ${e.gen}, ${stamp(e.at)}, ${originOf(e.by)}`);
      if (e.failed) {
        lines.push(`;; failed at replay: ${e.failed.error}`);
        for (const l of e.form.split('\n')) lines.push(';; ' + l);
      } else { lines.push(e.form); saved++; }
    }
    this.io.mkdir(configDir);
    this.io.append(file, lines.join('\n') + '\n');
    return { file, saved, ...this.reset('saved to init.scm') };
  }

  revertEntry(gen: number) {
    const i = this.entries.findIndex(e => e.gen === gen);
    if (i < 0) return null;
    this.checkpointQuiet(`before reverting entry ${gen}`);
    const [e] = this.entries.splice(i, 1);
    this.changeEpoch(`entry ${gen} reverted`);
    return { gen: e.gen, form: e.form, by: e.by, epoch: this.epoch };
  }

  checkpointQuiet(reason: string) {
    if (!this.entries.length) return;
    try { this.checkpoint({ reason }); } catch (e) { this.hooks.warning(reason, e); }
  }

  replayEntries(run: (text: string) => void, errorText: (error: unknown) => string,
      failed?: (entry: ImageEntry, error: string) => void): number {
    let failures = 0;
    for (const entry of this.entries) {
      delete entry.failed;
      try { run(entry.form); }
      catch (error) {
        const message = errorText(error);
        entry.failed = { error: message, at: Date.now() };
        failures++;
        failed?.(entry, message);
      }
    }
    return failures;
  }

  problems() { return this.entries.filter(e => e.failed).map(e => ({ gen: e.gen, at: e.at, by: e.by, origin: originOf(e.by), form: e.form, error: e.failed!.error })); }
  list() { return this.entries.map(e => ({ gen: e.gen, at: e.at, by: e.by, origin: originOf(e.by), form: e.form, failed: e.failed?.error })); }

  render(safe?: string): string {
    const out = [`Image log: ${this.entries.length} entries, generation ${this.gen}, epoch ${this.epoch}`, `(${this.file})`, ''];
    if (safe) out.splice(2, 0, `SAFE MODE (${safe}): init.scm and these entries were not run; M-x image-rollback, image-restart`);
    const gens = this.generations();
    if (gens.length) out.splice(out.length - 1, 0, `${gens.length} generations, newest ${gens.at(-1)!.id} (M-x image-generations)`);
    for (const e of this.entries) {
      out.push(`#${e.gen}  ${stamp(e.at)}  ${originOf(e.by)}${e.failed ? '  FAILED AT REPLAY: ' + e.failed.error : ''}`);
      out.push(e.form, '');
    }
    return out.join('\n');
  }
}
