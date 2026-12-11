/* The Scheme read boundary. Transport data and page cursors never enter Scheme as writable authority. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L;
const PAGE = 16, MAX_LOCATIONS = 5000;
class DocumentRef {
  readonly pin: EdLanguageDocument;
  constructor(pin: EdLanguageDocument) { this.pin = pin; }
  __print() { return '#<language-document>'; }
}
class Cursor { __print() { return '#<language-page-cursor>'; } }
interface Stream { doc: DocumentRef; kind: string; raw: unknown[]; start: number; seen: Set<string> }
const pending = new WeakMap<Cursor, Stream>();
// Preparing an on-demand fence gives the caller an ordinary captured buffer target with
// one additional lease: the attachment that completed initialization, not a future reopen.
const preparations = new WeakMap<EdBufferEditTarget, () => boolean>();
function arity(name: string, args: SchemeValue[], min: number, max = min) {
  if (args.length < min || args.length > max) L.signal('wrong-number-of-arguments', name, args.length);
}
L.D('document-ref', 'TARGET [POSITION]', 'Pin an attached language document at a one-based accessible gap without synchronizing or starting a server.', (args: SchemeValue[]) => {
  arity('document-ref', args, 1, 2);
  const [target, pos] = args;
  if (Ed.isBufferEditTarget(target)) {
    const ready = preparations.get(target);
    if (ready && (!target.live() || !ready())) return false;
  }
  const b = Ed.isBufferEditTarget(target) ? (target.validate(), target.buffer) : target;
  if (!(b instanceof Ed.Buffer)) return L.signal('wrong-type-argument', 'Expected a buffer or captured buffer target');
  const p = args.length === 1 ? b.pt : pos instanceof Ed.Marker ? pos.buffer === b ? pos.pos : null :
    typeof pos === 'number' && Number.isSafeInteger(pos) ? pos - 1 : null;
  if (p === null || !Number.isSafeInteger(p)) return L.signal('args-out-of-range', 'Expected a position in the target buffer');
  return new DocumentRef(Ed.lsp.documentAt(b, p));
});
// A real host turn, not a chain of resolved promises that starves input. Quitting the idle wait
// only rejects it: no send, sync, decode, or cursor advancement is scheduled by the callback.
function inputTurn() {
  const { promise, resolve } = Promise.withResolvers<void>();
  Ed.host.idle(resolve);
  return Ed.jobs.waitFor(promise);
}
Ed.blockingEditorPrimitive('%language-prepare', '', 'Attach an on-demand fence if necessary and await this exact input target. C-g quits.', async args => {
  arity('%language-prepare', args, 0);
  const target = Ed.captureBufferEditTarget(), ready = await Ed.lsp.prepareDocument(inputTurn);
  if (!ready || !target.live()) return false;
  preparations.set(target, ready);
  return target;
});
// Several consumers can share one connection. One stdout callback can settle all their
// promises; don't run all their decoders in its microtask queue. Give each page its own
// backend input turn, independently of how the transport framed or batched the replies.
const queued = new Set<() => void>();
let scheduled = false;
function servePage() {
  const first = queued.values().next();
  if (!first.done) { queued.delete(first.value); first.value(); }
  if (queued.size) Ed.host.idle(servePage);
  else scheduled = false;
}
function pageTurn(decode: () => SchemeValue) {
  const { promise, resolve, reject } = Promise.withResolvers<SchemeValue>();
  const work = () => { try { resolve(decode()); } catch (e) { reject(e); } };
  queued.add(work);
  if (!scheduled) { scheduled = true; Ed.host.idle(servePage); }
  return Ed.jobs.waitFor(promise, () => { queued.delete(work); resolve(false); });
}
function page(stream: Stream) {
  const { doc, kind, raw, start, seen } = stream, end = Math.min(start + PAGE, raw.length);
  const next = end < raw.length && new Cursor();
  const value = doc.pin.decode(kind, raw, start, end, seen, next);
  if (next && value !== false) { stream.start = end; pending.set(next, stream); }
  return value;
}
Ed.blockingEditorPrimitive('language-request', 'DOCUMENT KIND ARGS', 'Ask for one typed location page, or resume a cursor with kind next. C-g cancels this wait and its RPC.', async args => {
  arity('language-request', args, 3);
  const [doc, tag, arg] = args;
  if (!(doc instanceof DocumentRef) || !(tag instanceof L.S.Sym)) return L.signal('wrong-type-argument', 'Expected a language document and request kind');
  if (tag.name === 'next') {
    if (!(arg instanceof Cursor)) return L.signal('wrong-type-argument', 'Expected a language page cursor');
    const stream = pending.get(arg), origin = Ed.captureBufferEditTarget();
    if (!stream || stream.doc !== doc) return L.signal('user-error', 'Invalid language page cursor');
    return pageTurn(() => {
      if (!origin.live() || !doc.pin.current()) return false;
      if (pending.get(arg) !== stream) return L.signal('user-error', 'Language page cursor already used');
      const value = page(stream);
      if (value !== false) pending.delete(arg);
      return value;
    });
  }
  if (!Array.isArray(arg) || arg.length) return L.signal('wrong-type-argument', 'Expected an empty location request vector');
  await inputTurn();
  const raw = await doc.pin.request(tag.name);
  if (raw === undefined || !doc.pin.current()) return false;
  const rows = raw === null ? [] : Array.isArray(raw) ? raw : [raw];
  if (rows.length > MAX_LOCATIONS) return L.signal('user-error', `Language server returned more than ${MAX_LOCATIONS} locations`);
  return pageTurn(() => doc.pin.current() && page({ doc, kind: tag.name, raw: rows, start: 0, seen: new Set<string>() }));
});
})();
