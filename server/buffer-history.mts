// Read-only navigation over the same retained, journal-backed batches used for OT.
import { setImmediate as nextTurn } from 'node:timers/promises';
import { CLIENT_QUEUE_CAP, MAX_LINE, ProtoError, isObj } from './proto.mts';
import { diffOps } from './watch.mts';
import type { By } from './proto.mts';
import type { HistEntry, SBuf } from './buffers.mts';
import type { Client } from './session.mts';

const CHECKPOINT_EVERY = 128;
const CHECKPOINT_UNITS = 16 * 1024 * 1024; // At most 32 MiB of UTF-16 checkpoint text per buffer.
const STEP = 128;
const TIME_PAGE = 128;
const timePage = (ver: number) => Math.floor((ver - 1) / TIME_PAGE);
export interface HistoryStamp { at: number | null; by: By | null }
interface Checkpoint { ver: number; text: string }

const lost = () => new ProtoError('stale_base', 'That version is no longer in the retained buffer history');
interface HistoryRope { length: number; toString(): string; splice(pos: number, del: number, ins: string): unknown }
type BaseRope = HistoryRope & { readonly ch: readonly string[] };
function makeRope(text: string): BaseRope {
  const { Rope } = globalThis as typeof globalThis & { Rope: new(s: string) => BaseRope };
  return new Rope(text);
}
const stale = () => new ProtoError('stale_base', 'The buffer changed since the history preview; inspect it again before restoring');

export class BufferHistory {
  readonly entries = new Map<number, HistEntry>();
  bytes = 0;
  oldest: HistoryStamp & { ver: number } = { ver: 0, at: null, by: null };
  private base: BaseRope | null = null;
  private checkpoints: Checkpoint[] = [];
  private units = 0;
  private stride = CHECKPOINT_EVERY;
  private timeMin = new Map<number, number>();

  start(ver: number, text: string, stamp: HistoryStamp): void {
    this.oldest = { ver, ...stamp };
    this.base = makeRope(text);
  }
  get available(): boolean { return this.base !== null; }
  // A shallow snapshot of immutable strings; later trimming can splice the rope during async I/O.
  baseChunks(): readonly string[] | undefined { return this.base?.ch.slice(); }
  stamp(ver: number): HistoryStamp {
    const entry = ver === this.oldest.ver ? this.oldest : this.entries.get(ver);
    if (!entry) throw lost();
    return { at: entry.at, by: entry.by };
  }
  push(entry: HistEntry, rope: HistoryRope): void {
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
  private remove(entry: HistEntry): void {
    this.entries.delete(entry.ver); this.bytes -= entry.bytes;
  }
  drop(entry: HistEntry): void {
    this.remove(entry);
    this.oldest = { ver: entry.ver, at: entry.at, by: entry.by };
    // Within the oldest page a dropped minimum is still a safe lower bound.
    if (entry.ver % TIME_PAGE === 0) this.timeMin.delete(timePage(entry.ver));
    if (this.base) for (const [pos, del, ins] of entry.ops) this.base.splice(pos, del.length, ins);
    const first = this.checkpoints[0];
    if (first && first.ver <= entry.ver) { this.checkpoints.shift(); this.units -= first.text.length; }
    if (!this.checkpoints.length) this.stride = CHECKPOINT_EVERY;
  }
  rollback(entry: HistEntry): void {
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

  async text(ver: number, latest: number, live: HistoryRope): Promise<string> {
    if (!this.base || ver < this.oldest.ver || ver > latest) throw lost();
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
      if (!entry) throw lost();
      if (forward) for (const [pos, del, ins] of entry.ops) rope.splice(pos, del.length, ins);
      else for (let i = entry.ops.length - 1; i >= 0; i--) {
        const [pos, del, ins] = entry.ops[i]; rope.splice(pos, ins.length, del);
      }
      budget -= 1 + entry.ops.length + Math.floor(entry.bytes / 2048);
      if (budget <= 0 && v !== ver) { await nextTurn(); budget = STEP; }
    }
    return rope.toString();
  }
}

function optionalInt(value: unknown, key: string, signed = false): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || (!signed && value < 0)) {
    throw new ProtoError('bad_request', `${key} must be ${signed ? 'an integer' : 'a non-negative integer'}`);
  }
  return value;
}

export async function bufferHistory(client: Client, sb: SBuf, request: unknown): Promise<unknown> {
  if (!isObj(request) || (request.action !== 'inspect' && request.action !== 'restore')) {
    throw new ProtoError('bad_request', 'buffer-history requires an inspect or restore request');
  }
  const version = optionalInt(request.version, 'version');
  const restore = request.action === 'restore';
  const offset = restore ? undefined : optionalInt(request.offset, 'offset', true);
  const time = restore ? undefined : optionalInt(request.time, 'time', true);
  if (restore) {
    if (version === undefined || optionalInt(request.latest, 'latest') === undefined || typeof request.incarnation !== 'string') {
      throw new ProtoError('bad_request', 'restore requires version, latest and incarnation');
    }
  }
  if (!sb.journal || !sb.history.available) throw new ProtoError('bad_request', 'This buffer has no retained journal history');
  const { owner, history } = sb;
  owner.checkHistoryWrite(sb);
  const { seq } = owner;
  const ensureLive = () => {
    if (owner.byJid.get(sb.jid) !== sb) throw restore ? stale() : new ProtoError('no_buffer', 'The buffer no longer exists');
  };
  // An uncommitted version can disappear on a write failure. Do not hand it out as a cursor or
  // let a restore race it. A thread may also have unsequenced edits in the live rope while held.
  for (let pending; sb.hold || (pending = history.entries.get(sb.ver)?.pending);) {
    if (sb.hold) await seq.waitHeld(sb);
    else { try { await pending; } catch { /* The sequencer rolled the group back. */ } }
    ensureLive();
  }
  const latest = sb.ver, oldest = history.oldest.ver, incarnation = sb.jid;
  if (restore && (request.latest !== latest || request.incarnation !== incarnation)) throw stale();

  let selected: number;
  if (restore) selected = version!;
  else if (time === undefined) selected = Math.max(oldest, Math.min(latest, (version ?? latest) + (offset ?? 0)));
  else selected = history.atTime(time, latest);
  const stamp = history.stamp(selected);
  const text = await history.text(selected, latest, sb.ed.rope);
  ensureLive();
  owner.checkHistoryWrite(sb);
  if (!restore) {
    const value = { version: selected, latest, oldest, ...stamp, text, incarnation };
    // The call codec sends one NDJSON result, unlike the chunked ordinary buffer snapshot.
    if (text.length * 6 + JSON.stringify(stamp.by).length * 3 > MAX_LINE - 1024 &&
        Buffer.byteLength(JSON.stringify(value)) > MAX_LINE - 1024) {
      throw new ProtoError('too_large', 'This version is too large for a single history reply');
    }
    return value;
  }

  // No await between this last guard and applying the batch: disk, thread and client edits all
  // advance the same version. A hold during reconstruction might not have advanced it yet.
  if (sb.ver !== latest || sb.hold) throw stale();
  const by = client.by(), ops = diffOps(sb.text, text);
  const undo = { g: `history-restore-${latest + 1}` };
  if (JSON.stringify({ t: 'edits', buf: sb.id, ver: latest + 1, by, ops, undo }).length > CLIENT_QUEUE_CAP - 32) {
    throw new ProtoError('too_large', 'The restore diff is too large for a single edits batch');
  }
  const entry = seq.applyBatch(sb, ops, by, { cid: client.cid, undo });
  await seq.commit(sb, entry, null);
  return { version: entry.ver };
}
