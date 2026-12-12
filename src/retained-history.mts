// Ordered retained batches, a moving base and bounded checkpoints shared by both owners.
const CHECKPOINT_EVERY = 128;
const CHECKPOINT_UNITS = 16 * 1024 * 1024; // At most 32 MiB of UTF-16 checkpoint text per buffer.
const STEP = 128;
const TIME_PAGE = 128;
const timePage = (ver: number) => Math.floor((ver - 1) / TIME_PAGE);
export interface HistoryStamp<Writer> { at: number | null; by: Writer | null }
export interface HistoryBatch<Writer> { ver: number; at: number; by: Writer; bytes: number; ops: [pos: number, del: string, ins: string][] }
interface Checkpoint { ver: number; text: string }
interface HistoryRope { length: number; toString(): string; splice(pos: number, del: number, ins: string): unknown }
type BaseRope = HistoryRope & { readonly ch: readonly string[] };
function makeRope(text: string): BaseRope {
  const { Rope } = globalThis as typeof globalThis & { Rope: new(s: string) => BaseRope };
  return new Rope(text);
}

export class RetainedHistory<Writer, Entry extends HistoryBatch<Writer>> {
  readonly entries = new Map<number, Entry>();
  bytes = 0;
  oldest: HistoryStamp<Writer> & { ver: number } = { ver: 0, at: null, by: null };
  private base: BaseRope | null = null;
  private checkpoints: Checkpoint[] = [];
  private units = 0;
  private stride = CHECKPOINT_EVERY;
  private timeMin = new Map<number, number>();
  private readonly lost: () => Error;
  private readonly nextTurn: () => Promise<void>;

  constructor(lost: () => Error, nextTurn: () => Promise<void>) {
    this.lost = lost;
    this.nextTurn = nextTurn;
  }
  start(ver: number, text: string, stamp: HistoryStamp<Writer>): void {
    this.oldest = { ver, ...stamp };
    this.base = makeRope(text);
  }
  get available(): boolean { return this.base !== null; }
  // A shallow snapshot of immutable strings; later trimming can splice the rope during async I/O.
  baseChunks(): readonly string[] | undefined { return this.base?.ch.slice(); }
  stamp(ver: number): HistoryStamp<Writer> {
    const entry = ver === this.oldest.ver ? this.oldest : this.entries.get(ver);
    if (!entry) throw this.lost();
    return { at: entry.at, by: entry.by };
  }
  push(entry: Entry, rope: HistoryRope): void {
    if (this.base) {
      const page = timePage(entry.ver);
      this.timeMin.set(page, Math.min(this.timeMin.get(page) ?? Infinity, entry.at));
    }
    this.entries.set(entry.ver, entry); this.bytes += entry.bytes;
    if (!this.base || entry.ver % this.stride || rope.length > CHECKPOINT_UNITS) return;
    const text = rope.toString();
    this.checkpoints.push({ ver: entry.ver, text }); this.units += text.length;
    // Thin checkpoints across the whole window rather than losing all quick seeks into its older half.
    while (this.units > CHECKPOINT_UNITS) {
      this.stride *= 2;
      this.checkpoints = this.checkpoints.filter(c => {
        if (c.ver % this.stride === 0) return true;
        this.units -= c.text.length; return false;
      });
    }
  }
  private remove(entry: Entry): void {
    this.entries.delete(entry.ver); this.bytes -= entry.bytes;
  }
  drop(entry: Entry): void {
    this.remove(entry);
    this.oldest = { ver: entry.ver, at: entry.at, by: entry.by };
    // Within the oldest page a dropped minimum is still a safe lower bound.
    if (entry.ver % TIME_PAGE === 0) this.timeMin.delete(timePage(entry.ver));
    if (this.base) for (const [pos, del, ins] of entry.ops) this.base.splice(pos, del.length, ins);
    const first = this.checkpoints[0];
    if (first && first.ver <= entry.ver) { this.checkpoints.shift(); this.units -= first.text.length; }
    if (!this.checkpoints.length) this.stride = CHECKPOINT_EVERY;
  }
  rollback(entry: Entry): void {
    this.remove(entry);
    const page = timePage(entry.ver), lower = Math.max(this.oldest.ver, page * TIME_PAGE);
    if (entry.ver === lower + 1) this.timeMin.delete(page);
    else if (this.timeMin.get(page) === entry.at) {
      let at = Infinity;
      for (let v = entry.ver - 1; v > lower; v--) at = Math.min(at, this.entries.get(v)!.at);
      this.timeMin.set(page, at);
    }
    const last = this.checkpoints.at(-1);
    if (last?.ver === entry.ver) { this.checkpoints.pop(); this.units -= last.text.length; }
    if (!this.checkpoints.length) this.stride = CHECKPOINT_EVERY;
  }

  atTime(time: number, latest: number): number {
    // Timestamps need not increase with version (the clock can go backwards). Skip whole
    // pages by their minimum timestamp: at 100k batches there are fewer than 800 pages to test.
    const oldest = this.oldest.ver;
    for (let v = latest; v > oldest;) {
      const page = timePage(v), lower = Math.max(oldest, page * TIME_PAGE);
      if ((this.timeMin.get(page) ?? Infinity) <= time) {
        for (; v > lower; v--) if (this.entries.get(v)!.at <= time) return v;
      }
      v = lower;
    }
    return oldest;
  }

  async text(ver: number, latest: number, live: HistoryRope, check?: () => void): Promise<string> {
    check?.();
    if (!this.base || ver < this.oldest.ver || ver > latest) throw this.lost();
    if (ver === latest) return live.toString();
    let from = this.oldest.ver;
    let checkpoint: Checkpoint | undefined;
    let lo = 0, hi = this.checkpoints.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.checkpoints[mid].ver < ver) lo = mid + 1; else hi = mid;
    }
    for (let i = Math.max(0, lo - 1); i <= lo && i < this.checkpoints.length; i++) {
      const c = this.checkpoints[i];
      if (c.ver <= latest && Math.abs(c.ver - ver) < Math.abs(from - ver)) { from = c.ver; checkpoint = c; }
    }
    if (latest - ver < Math.abs(from - ver)) { from = latest; checkpoint = undefined; }
    const text = checkpoint?.text ?? (from === latest ? live.toString() : this.base.toString());
    if (from === ver) return text;
    const rope = makeRope(text);
    const forward = from < ver;
    let budget = STEP;
    for (let v = from; v !== ver;) {
      const entry = this.entries.get(forward ? ++v : v--);
      if (!entry) throw this.lost();
      for (let i = forward ? 0 : entry.ops.length - 1; forward ? i < entry.ops.length : i >= 0; forward ? i++ : i--) {
        const [pos, del, ins] = entry.ops[i];
        if (forward) rope.splice(pos, del.length, ins); else rope.splice(pos, ins.length, del);
        budget -= 1 + Math.floor((del.length + ins.length) / 1024);
        if (budget <= 0) { await this.nextTurn(); check?.(); budget = STEP; }
      }
      if (--budget <= 0 && v !== ver) { await this.nextTurn(); check?.(); budget = STEP; }
    }
    return rope.toString();
  }
}
