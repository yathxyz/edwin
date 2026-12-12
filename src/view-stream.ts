/* Pull cursors owned by this runtime. Neither a frame nor the opaque cursor
   encodes a filesystem path, process grant, or authority to select a frame. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const ROWS = 64, BYTES = 32 * 1024, SLICE = 4, STREAMS = 128;
const frame = () => E.frame ?? E.implicit;
const refuse = (message: string): never => L.signal('user-error', message);
const stale = () => new L.SchemeError('stale-view-stream', 'View stream is closed or no longer current', []);
class Stream { __print() { return '#<view-stream>'; } }
interface Cursor {
  frame: EdFrameState; owner: EdViewOwner; buffer?: EdBuffer; source: EdViewSource;
  pending?: (reason: Error) => void; batch: EdViewRow[]; offset: number; end: boolean;
}
const active = new Map<Stream, Cursor>();
function owner(v: SchemeValue): EdViewOwner {
  if (v === (E.frame ?? false)) return frame();
  if (v instanceof Ed.Buffer && v === E.current && E.buffers.includes(v)) return v;
  return refuse('Expected the current buffer or selected frame');
}
function permitted() {
  if (Ed.proc?.replaying() || globalThis.EdCursors?.replaying()) refuse('Cannot use a view stream during replay');
}
function reserve(v: SchemeValue, spec: SchemeValue) {
  permitted();
  const target = owner(v);
  if (!Array.isArray(spec) || !(spec[0] instanceof L.Sym)) return refuse('Expected a typed view request vector');
  const tag = spec[0].name, factory = tag === 'directory' ? Ed.directoryView : tag === 'project-grep' ? Ed.grepView :
    tag === 'compile' ? Ed.compileView : tag === 'jobs' ? Ed.jobsView : tag === 'history' ? Ed.historyView :
    tag === 'worktree' ? Ed.worktreeView : undefined;
  if (!factory) return refuse('Unknown or unavailable view source');
  if (active.size >= STREAMS) return refuse('Too many open view streams');
  const source = factory(spec, target), s = new Stream();
  active.set(s, { frame: frame(), owner: target, source, batch: [], offset: 0, end: false });
  return s;
}
function open(v: SchemeValue, spec: SchemeValue) {
  const s = reserve(v, spec), c = active.get(s)!;
  if (c.source.admit) {
    dispose(s, c);
    return L.signal('cannot-block', 'Opening this stream needs a suspending editor thread');
  }
  return s;
}
function dispose(s: Stream, c: Cursor) {
  if (!active.delete(s)) return;
  c.pending?.(stale()); c.pending = undefined; c.batch = [];
  if (c.frame === E.implicit || Ed.frameLive(c.frame)) Ed.withCommandFrame(c.frame, () => c.source.close());
  else c.source.close(); // Owner destruction still cancels resources.
}
function token(v: SchemeValue) {
  if (!(v instanceof Stream)) return L.signal('wrong-type-argument', 'Expected a view stream');
  return v;
}
function cursor(s: Stream) {
  permitted();
  const c = active.get(s);
  // Refusing another frame must not consume or close its cursor.
  if (!c || c.frame !== frame()) throw stale();
  return live(s, c);
}
function live(s: Stream, c: Cursor) {
  if (active.get(s) !== c) throw stale();
  if (c.source.valid && !Ed.withCommandFrame(c.frame, () => c.source.valid!())) {
    dispose(s, c); throw stale();
  }
  return c;
}
function close(v: SchemeValue): false {
  const s = token(v), c = active.get(s);
  if (c) { permitted(); if (c.frame !== frame()) throw stale(); dispose(s, c); }
  return false;
}
// Conservative encoded size: 3 bytes/UTF-16 unit covers even unpaired surrogate
// replacement; scalars, lengths, vector slots and tags are charged too. Reject
// overlarge records rather than truncating an identity or revision for display.
function bytes(value: SchemeValue, depth = 0): number {
  if (depth > 8) return BYTES + 1;
  if (typeof value === 'string') return 8 + 3 * value.length;
  if (value instanceof L.Sym) return 8 + 3 * value.name.length;
  if (typeof value === 'number') return 24;
  if (typeof value === 'boolean') return 1;
  if (!Array.isArray(value) || value.length > BYTES / 8) return BYTES + 1;
  let n = 8 + 8 * value.length;
  for (const field of value) { n += bytes(field, depth + 1); if (n > BYTES) break; }
  return n;
}
function budget(v: SchemeValue, max: number) {
  if (typeof v === 'bigint' && v > 0n) return v > max ? max : Number(v);
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) return refuse('Expected a positive integer page budget');
  return Math.min(max, v);
}
type Page = [EdViewRow[], Stream | false];
function next(v: SchemeValue, n: SchemeValue, time: SchemeValue): Promise<Page> {
  const s = token(v), c = cursor(s), limit = budget(n, ROWS), ms = budget(time, SLICE);
  if (c.pending) return refuse('A view stream page is already pending');
  const reply = Promise.withResolvers<Page>();
  c.pending = reply.reject;
  async function pull(): Promise<Page> {
    if (!c.end || c.batch.length) {
      // One input turn per published page, even when the previous source read
      // supplied enough rows for several byte-limited Scheme renders.
      const turn = Promise.withResolvers<void>();
      setTimeout(turn.resolve, 0); await turn.promise;
      live(s, c);
    }
    if (c.offset === c.batch.length && !c.end) {
      const page = await Ed.withCommandFrame(c.frame, () => c.source.read(limit, ms));
      live(s, c);
      if (page.rows.length > limit) return refuse('Provider exceeded its row budget');
      c.batch = page.rows; c.offset = 0; c.end = page.done;
    }
    let used = 16;
    const start = c.offset;
    while (c.offset < c.batch.length && c.offset - start < limit) {
      const size = bytes(c.batch[c.offset]) + 8;
      if (size + 16 > BYTES) return refuse('View row exceeds the page byte limit');
      if (used + size > BYTES) break;
      used += size; c.offset++;
    }
    const all = c.offset === c.batch.length;
    const rows = start === 0 && all ? c.batch : c.batch.slice(start, c.offset);
    if (all) { c.batch = []; c.offset = 0; }
    return [rows, all && c.end ? false : s];
  }
  void pull().then(value => {
    if (active.has(s)) { c.pending = undefined; reply.resolve(value); }
  }, error => {
    reply.reject(error); dispose(s, c);
  });
  return reply.promise;
}
function disposeMatching(match: (c: Cursor) => boolean) {
  for (const [s, c] of active) if (match(c)) dispose(s, c);
}
const shutdown = () => disposeMatching(() => true);
Ed.onFrameEvent(({ type, frame }) => {
  if (type === 'blur' && frame && !Ed.frameLive(frame)) disposeMatching(c => c.frame === frame);
});
// A standalone browser keeps probing for a daemon. A failed handshake is not a
// lost session: it must not revoke a local file picker or directory listing.
let online = Ed.sync?.state === 'online';
Ed.sync?.on('state', state => {
  if (state === 'online') online = true;
  else if (state === 'offline' && online) { online = false; shutdown(); }
});
Ed.viewStreams = { owner, open, next, close, shutdown, check: v => cursor(token(v)).source,
  exhausted: v => { const c = cursor(token(v)); return !c.pending && c.end && c.batch.length === 0; },
  retire: b => disposeMatching(c => c.owner === b || c.buffer === b),
  releaseSource: source => disposeMatching(c => c.source === source),
  tie: (v, b) => {
    const c = cursor(token(v));
    if (c.buffer && c.buffer !== b) refuse('Cannot transfer a view stream to another buffer');
    c.buffer = b;
  },
  release: v => { const s = token(v), c = active.get(s); if (c) dispose(s, c); } };
function arity(args: SchemeValue[], n: number, name: string) {
  if (args.length !== n) L.signal('wrong-number-of-arguments', name, args.length);
}
const opening = L.D<SchemeProcedure>('view-stream-open', 'OWNER SPEC', 'Open a typed request in the current buffer or frame without changing its authority.', (args: SchemeValue[]) => {
  arity(args, 2, 'view-stream-open'); return open(args[0], args[1]);
});
opening.gen = function* (args) {
  arity(args, 2, 'view-stream-open');
  if (!L.S.canSuspendHere()) return open(args[0], args[1]);
  const s = reserve(args[0], args[1]), c = active.get(s)!;
  if (c.source.admit) {
    L.S.threadState!.viewFrame = c.frame;
    const ready = Promise.withResolvers<void>();
    c.pending = ready.reject;
    setTimeout(() => {
      if (!active.has(s)) return;
      try { void Promise.resolve(Ed.withCommandFrame(c.frame, () => live(s, c).source.admit!())).then(ready.resolve, ready.reject); }
      catch (error) { ready.reject(error); }
    }, 0);
    try { yield new L.S.Block(ready.promise, 'view-stream-open'); live(s, c); }
    catch (error) { dispose(s, c); throw error; }
    finally { c.pending = undefined; }
  }
  return s;
};
const read = L.D<SchemeProcedure>('view-stream-next', 'STREAM LIMIT MS', 'Read a bounded #(ROWS CONTINUATION) page. Each row is #(ID REVISION DATA).',
  () => L.signal('cannot-block', 'Reading a view stream needs a suspending editor thread'));
read.gen = function* (args) {
  if (!L.S.canSuspendHere()) return read(args) as SchemeValue;
  arity(args, 3, 'view-stream-next');
  const s = token(args[0]), pending = next(s, args[1], args[2]);
  L.S.threadState!.viewFrame = active.get(s)!.frame;
  // C-g is thrown into the suspended evaluator, not necessarily into the
  // producer promise. Dispose even when Scheme has no unwind-protect.
  try { return (yield new L.S.Block(pending, 'view-stream-next')) as SchemeValue; }
  catch (error) { Ed.viewStreams.release(s); throw error; }
};
L.D('view-stream-close!', 'STREAM', 'Cancel the source and reject any pending page.', (args: SchemeValue[]) => {
  arity(args, 1, 'view-stream-close!'); return close(args[0]);
});
})();
