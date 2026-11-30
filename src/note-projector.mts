// Saved-note records and the projection queue shared by edwind and standalone Edwin.
import { NOTE_EXT, type ParseResult } from './notes-parse.mts';
import type { IndexEntry } from './notes-index.mts';

/* Brain limits values in the record. Never truncate an identifier or link into a different name. */
const MAX_ID = 200, MAX_TITLE = 1000, MAX_NAME = 1000, MAX_LINK = 2048;
export const TAG = /^[^\s"(),:+.\-][^\s"(),:]{0,63}$/u;
const CONFLICT = /\.sync-conflict-/;
const REFUSED = new Set([400, 409, 413]);
export const SETTLE_MS = 2000, RETRY_MIN_MS = 1000, RETRY_MAX_MS = 5 * 60 * 1000;
export const REQUEST_TIMEOUT_MS = 60 * 1000, ANSWER_BYTES = 64 * 1024;
/* The first N UTF-16 units of S, without half a surrogate pair at the end. */
const cut = (s: string, n: number): string => s.length <= n ? s : s.slice(0, /[\uD800-\uDBFF]/.test(s[n - 1]) ? n - 1 : n);

export interface ProjectedNote { id: string; title: string; aliases?: string[]; tags?: string[]; parent?: string; links?: string[] }
export interface ProjectedFile { path: string; tags: string[]; notes: ProjectedNote[] }

/* REC is the saved parse, or null when the file is gone. TAGS are applied to every note in the file. */
export function recordOf(id: string, rec: ParseResult | null, tags: string[]): ProjectedFile {
  const out: ProjectedFile = { path: id, tags, notes: [] };
  if (!rec) return out;
  const byId = new Map<string, ProjectedNote>();
  const strings = (xs: string[]) => xs.filter(x => x.length <= MAX_NAME);
  const note = (noteId: string | null, title: string, tags: string[], aliases: string[], parent: string | null): string | null => {
    if (!noteId || noteId.length > MAX_ID) return null;
    if (byId.has(noteId)) return noteId;   // a copied heading: the first entry with the id is the note
    const n: ProjectedNote = { id: noteId, title: cut(title, MAX_TITLE) };
    if (aliases.length) n.aliases = strings(aliases);
    if (tags.length) n.tags = strings(tags);
    if (parent && parent !== noteId) n.parent = parent;
    byId.set(noteId, n); out.notes.push(n);
    return noteId;
  };
  const fileId = note(rec.file.noteId, rec.file.title ?? id, rec.file.tags, rec.file.aliases, null);
  /* owners[i] is the note the text under heading i belongs to: its own id, else that of the nearest heading
     above that has one, else the file's. */
  const stack: { level: number; owner: string | null }[] = [], owners: { line: number; owner: string | null }[] = [];
  for (const h of rec.headings) {
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
    const above = stack.length ? stack[stack.length - 1].owner : fileId;
    const owner = note(h.noteId, h.title, h.tags, [], above) ?? above;
    stack.push({ level: h.level, owner }); owners.push({ line: h.line, owner });
  }
  let at = -1;
  for (const l of rec.links) {
    if (l.kind !== 'brain' || l.dst.length > MAX_LINK) continue;
    if (at >= 0 && owners[at].line > l.line) at = -1;
    while (at + 1 < owners.length && owners[at + 1].line <= l.line) at++;
    const owner = at >= 0 ? owners[at].owner : fileId;
    if (!owner) continue;
    const n = byId.get(owner)!;
    if (!n.links) n.links = [];
    if (!n.links.includes(l.dst)) n.links.push(l.dst);
  }
  return out;
}

/* Distinguish Brain's own refusal from an error page delivered by anything else. */
export function acceptedStatus(status: number, text: string): number {
  if (status >= 200 && status < 300) return status;
  if (REFUSED.has(status)) {
    let answer: unknown;
    try { answer = JSON.parse(text); } catch { /* not Brain's refusal */ }
    if (answer && typeof answer === 'object' && 'error' in answer && typeof answer.error === 'string') return status;
  }
  throw new Error(`brain answered ${status}`);
}

export interface ProjectionPlatform {
  files: ReadonlyMap<string, IndexEntry>;
  saved(id: string, e: IndexEntry): boolean;
  absent(id: string): boolean;
  /* Ready to use the current source, not a missing or substituted notes root. */
  ready?(): boolean;
  /* Optional last-moment checks for a mutable local disk/index. A stale entry waits for the next scan. */
  current?(id: string, e: IndexEntry): boolean;
  sha256(text: string): string;
  readLedger(): string | null;
  writeLedger(text: string): void;
  send(body: string): Promise<number>;
  cancel(): void;
  timer(fn: () => void, ms: number): () => void;
  log(level: 'info' | 'warn' | 'error', fields: Record<string, string | number>): void;
}

export class NoteProjector {
  /* File path -> SHA-256 of Brain's last record, with `!` if it refused the record. */
  readonly ledger = new Map<string, string>();
  private readonly hashes = new WeakMap<ParseResult, string>();
  timer: (() => void) | null = null;
  started = false;
  running = false;
  stopped = false;
  private dirty = false;
  private changed = false;
  retryMs = 0;
  private failed: string | null = null;

  private readonly io: ProjectionPlatform;
  private readonly tags: string[];
  private readonly to: string;
  private readonly settleMs: number;
  private readonly retryMinMs: number;
  constructor(io: ProjectionPlatform, tags: string[], to: string, settleMs = SETTLE_MS, retryMinMs = RETRY_MIN_MS) {
    this.io = io; this.tags = tags; this.to = to;
    this.settleMs = settleMs; this.retryMinMs = retryMinMs;
  }

  load(): boolean {
    try {
      const text = this.io.readLedger();
      if (text === null) return true;
      const saved = JSON.parse(text);
      if (!saved || saved.v !== 1 || saved.to !== this.to || !saved.files || typeof saved.files !== 'object') return false;
      for (const [id, hash] of Object.entries(saved.files)) {
        if (NOTE_EXT.test(id) && typeof hash === 'string') this.ledger.set(id, hash);
      }
      return true;
    } catch (e) {
      this.io.log('warn', { ledger: 'unreadable', error: message(e) });
      return false;
    }
  }

  save() {
    if (!this.dirty) return;
    try {
      this.io.writeLedger(JSON.stringify({ v: 1, to: this.to, files: Object.fromEntries(this.ledger) }));
      this.dirty = false;
    } catch (e) { this.io.log('warn', { ledger: 'not written', error: message(e) }); }
  }

  private hash(id: string, rec: ParseResult): string {
    let h = this.hashes.get(rec);
    if (!h) { h = this.io.sha256(JSON.stringify(recordOf(id, rec, this.tags))); this.hashes.set(rec, h); }
    return h;
  }

  private gone(id: string): boolean {
    return this.io.files.size !== 0 && !this.io.files.has(id) && this.io.absent(id);
  }

  private owed(): string[] {
    const out: string[] = [];
    if (this.io.ready?.() === false) return out;
    for (const [id, e] of this.io.files) {
      if (CONFLICT.test(id) || !this.io.saved(id, e)) continue;
      const h = this.hash(id, e.rec), have = this.ledger.get(id);
      if (have !== h && have !== '!' + h) out.push(id);
    }
    for (const id of this.ledger.keys()) if (this.gone(id)) out.push(id);
    // One bad file cannot block others.
    const i = this.failed === null ? -1 : out.indexOf(this.failed);
    if (i >= 0) out.push(out.splice(i, 1)[0]);
    return out;
  }

  schedule(ms = this.settleMs) {
    if (!this.started || this.stopped) return;
    if (this.running) { this.changed = true; return; }
    if (this.timer) return;
    this.timer = this.io.timer(() => { this.timer = null; void this.run(); }, ms);
  }

  async run() {
    if (this.running || this.stopped) return;
    this.running = true;
    let sent = 0, refused = 0, at: string | null = null;
    const t0 = Date.now();
    try {
      for (;;) {
        let progress = false;
        this.changed = false;
        for (const id of this.owed()) {
          if (this.stopped || this.io.ready?.() === false) return;
          // The source may have moved on during the last request.
          const e = this.io.files.get(id);
          if (e ? !this.io.saved(id, e) || this.io.current?.(id, e) === false : !this.gone(id)) continue;
          const body = JSON.stringify(recordOf(id, e ? e.rec : null, this.tags));
          at = id;
          const status = await this.io.send(body);
          this.retryMs = 0;
          if (this.failed === id) this.failed = null;
          if (REFUSED.has(status)) { refused++; this.io.log('warn', { file: id, refused: status }); }
          else sent++;
          if (e) this.ledger.set(id, (REFUSED.has(status) ? '!' : '') + this.io.sha256(body));
          else this.ledger.delete(id);
          this.dirty = progress = true;
        }
        if (!progress && !this.changed) break;
      }
    } catch (e) {
      if (this.stopped) return;
      this.failed = at;
      this.retryMs = Math.min(RETRY_MAX_MS, Math.max(this.retryMinMs, this.retryMs * 2));
      this.io.log('warn', { error: message(e), retryMs: this.retryMs });
    } finally {
      this.running = false;
      this.save();
      if (sent || refused) this.io.log('info', { sent, refused, ms: Date.now() - t0 });
      if (this.retryMs || this.dirty || this.changed) this.schedule(this.retryMs || this.retryMinMs);
    }
  }

  stop() {
    this.stopped = true;
    this.timer?.();
    this.timer = null;
    this.io.cancel();
    this.save();
  }
}

const message = (e: unknown) => e instanceof Error ? e.message : 'projection failed';
