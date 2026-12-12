/* The Scheme document boundary. Transport data and page cursors never enter Scheme as writable authority. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L;
const PAGE = 16;
const NO_ARGS: SchemeValue[] = [];
class DocumentRef {
  readonly pin: EdLanguageDocument;
  constructor(pin: EdLanguageDocument) { this.pin = pin; }
  __print() { return '#<language-document>'; }
}
class Cursor {
  readonly task?: Task;
  constructor(task?: Task) { this.task = task; }
  __print() { return '#<language-page-cursor>'; }
}
interface Stream { doc: DocumentRef; kind: SchemeSym; held: () => EdLanguagePages | undefined; task?: Task }
const pending = new WeakMap<Cursor, Stream>();
Ed.languageDocument = pin => new DocumentRef(pin);
function asDocument(value: SchemeValue) {
  return value instanceof DocumentRef ? value.pin : L.signal('wrong-type-argument', 'Expected a language document');
}
// A debounced reader belongs to the prompt or idle display, not the foreground
// command. Cancelling it must never consume the next key or cancel a sibling RPC.
const retired = Symbol('language task cancelled');
class Task {
  stopped = false;
  live = () => !this.stopped;
  pages?: WeakMap<Cursor, Stream>;
  private stops = new Set<() => void>();
  __print() { return '#<language-task>'; }
  cancel() { this.stopped = true; this.pages = undefined; for (const stop of this.stops) stop(); }
  wait: EdLanguageWait = (work, cancel) => new Promise((resolve, reject) => {
    const stop = () => { this.stops.delete(stop); cancel?.(); reject(retired); };
    work.then(value => { this.stops.delete(stop); resolve(value); }, e => { this.stops.delete(stop); reject(e); });
    if (this.stopped) stop(); else this.stops.add(stop);
  });
}
L.D('%language-task', '', 'Create a cancellation owner for language requests and their replies.', (args: SchemeValue[]) => {
  arity('%language-task', args, 0); return new Task();
});
L.D('%language-cancel!', 'TASK', 'Retire TASK, its page cursors and uncommitted plans, and cancel any wait.', (args: SchemeValue[]) => {
  arity('%language-cancel!', args, 1);
  if (!(args[0] instanceof Task)) return L.signal('wrong-type-argument', 'Expected a language task');
  args[0].cancel(); return false;
});
L.D('%language-document-if-ready', 'BUFFER', 'Pin an existing ready document at point, or #f. Never attach or start a server.', (args: SchemeValue[]) => {
  arity('%language-document-if-ready', args, 1);
  if (!(args[0] instanceof Ed.Buffer)) return L.signal('wrong-type-argument', 'Expected a buffer');
  const pin = Ed.lsp.documentIfReady(args[0]);
  return pin && new DocumentRef(pin);
});
L.D('document-live?', 'DOCUMENT', 'Whether the pinned source, projection and server incarnation are still current.', (args: SchemeValue[]) => {
  arity('document-live?', args, 1); return asDocument(args[0]).current();
});
L.D('document-at-point?', 'DOCUMENT', 'Whether DOCUMENT is live with its original caret and focus.', (args: SchemeValue[]) => {
  arity('document-at-point?', args, 1); return asDocument(args[0]).atPoint();
});
L.D('language-capable?', 'DOCUMENT KIND [REQUIRED?]', 'Whether the ready, current document supports this read. REQUIRED? signals when a live server lacks the capability.', (args: SchemeValue[]) => {
  arity('language-capable?', args, 2, 3);
  if (!(args[1] instanceof L.S.Sym)) return L.signal('wrong-type-argument', 'Expected a language request kind');
  if (args.length === 3 && typeof args[2] !== 'boolean') return L.signal('wrong-type-argument', 'Expected a boolean');
  return asDocument(args[0]).supports(args[1].name, args[2] === true);
});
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
L.D('document-edits-apply!', 'DOCUMENTS PLANS', 'Apply sorted #(BEG END TEXT) plans to pinned documents as one checked transaction. Return #(EDITS FILES); never save.', (args: SchemeValue[]) => {
  arity('document-edits-apply!', args, 2);
  const [documents, plans] = args;
  if (!Array.isArray(documents) || !Array.isArray(plans) || documents.length !== plans.length)
    return L.signal('wrong-type-argument', 'Expected parallel vectors of documents and edit plans');
  if (documents.length > 1000) return L.signal('args-out-of-range', 'Too many documents in workspace edit');
  return Ed.lsp.applyDocumentEdits(documents.map(asDocument), plans);
});
// A real host turn, not a chain of resolved promises that starves input. Quitting the idle wait
// only rejects it: no send, sync, decode, or cursor advancement is scheduled by the callback.
function inputTurn(wait: EdLanguageWait = Ed.jobs.waitFor) {
  const { promise, resolve } = Promise.withResolvers<void>();
  Ed.host.idle(resolve);
  return wait(promise);
}
Ed.blockingEditorPrimitive('%language-prepare', '', 'Attach an on-demand fence if necessary and await this exact input target. C-g quits.', async args => {
  arity('%language-prepare', args, 0);
  const target = Ed.captureBufferEditTarget();
  const kept = await Ed.lsp.prepareDocument(inputTurn, valid => {
    if (!target.live() || !valid()) return false;
    preparations.set(target, valid);
    return true;
  });
  return kept && target;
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
function pageTurn(decode: () => SchemeValue, wait: EdLanguageWait) {
  const { promise, resolve, reject } = Promise.withResolvers<SchemeValue>();
  const work = () => { try { resolve(decode()); } catch (e) { reject(e); } };
  queued.add(work);
  if (!scheduled) { scheduled = true; Ed.host.idle(servePage); }
  return wait(promise, () => { queued.delete(work); resolve(false); });
}
function page(doc: DocumentRef, kind: SchemeSym, pages: EdLanguagePages, task?: Task, held?: Stream['held']) {
  const batch = pages.pull(PAGE);
  if (!batch) return false;
  const next = batch.more && new Cursor(task), value: SchemeValue[] = [kind, batch.rows, next];
  if (batch.extra) value.push(...batch.extra);
  if (next) (task ? (task.pages ??= new WeakMap()) : pending).set(next, { doc, kind, task, held: held ?? doc.pin.retainPages(pages) });
  doc.pin.bind(value, doc);
  return value;
}
Ed.blockingEditorPrimitive('language-request', 'DOCUMENT KIND ARGS', 'Read one typed bounded page; next resumes its cursor. Optional trailing cancellation task for an owned background read.', async args => {
  arity('language-request', args, 3);
  const [doc, tag, input] = args;
  if (!(doc instanceof DocumentRef) || !(tag instanceof L.S.Sym)) return L.signal('wrong-type-argument', 'Expected a language document and request kind');
  // Capture the small argument vector before suspension; reject oversized vectors without copying.
  const vector = tag.name === 'next' && input instanceof Cursor ? [input] : input;
  if (!Array.isArray(vector) || vector.length > 4) return L.signal('wrong-type-argument', 'Expected a bounded language argument vector');
  const last = vector.at(-1), task = last instanceof Task ? last : undefined;
  const params = vector.length ? vector.slice(0, task ? -1 : undefined) : NO_ARGS;
  const wait = task?.wait ?? Ed.jobs.waitFor;
  if (task?.stopped) return false;
  try {
    if (tag.name === 'next') {
      const cursor = params[0];
      if (params.length !== 1 || !(cursor instanceof Cursor)) return L.signal('wrong-type-argument', 'Expected a language page cursor');
      if (cursor.task?.stopped) return false;
      const store = cursor.task ? cursor.task.pages! : pending;
      const stream = store.get(cursor), origin = !task && Ed.captureBufferEditTarget();
      if (!stream || stream.doc !== doc || task && task !== stream.task) return L.signal('user-error', 'Invalid language page cursor');
      try {
        return await pageTurn(() => {
          if (store.get(cursor) !== stream) return L.signal('user-error', 'Language page cursor already used');
          // Consume before calling the decoder. A failed pull may already have advanced its iterator.
          store.delete(cursor);
          if (stream.task?.stopped || origin && !origin.live() || !doc.pin.current()) return false;
          const pages = stream.held();
          return !!pages && page(doc, stream.kind, pages, task, stream.held);
        }, wait);
      } finally { store.delete(cursor); } // also release a request cancelled before its turn
    }
    await inputTurn(wait);
    if (task?.stopped) return false;
    const pages = await doc.pin.request(tag.name, params, wait, task?.live);
    if (!pages || !doc.pin.current() || task?.stopped) return false;
    return await pageTurn(() => !task?.stopped && doc.pin.current() && page(doc, tag, pages, task), wait);
  } catch (e) { if (task?.stopped) return false; throw e; }
});
})();
