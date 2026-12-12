/* Live Scheme commands and the desktop evaluation scheduler. The daemon uses the same
   request interface but runs on its own scheduler (sync.ts). */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, L = globalThis.L, S = L.S;
const { CMD, D, intern, signal } = L;

type Source = { buf: EdBuffer; start: number; end: number };
type Overlay = { start: number; end: number; lineStart: number; text: string; error: boolean };
const overlays = new WeakMap<EdBuffer, Map<number, Overlay>>();
let highlighted: { buf: EdBuffer; ver: number; range: [number, number] } | null = null;
let displayedLocation = 0;
let lastError: (() => void) | undefined;

H.lineAdornments = b => overlays.get(b);
H.schemeHighlight = b => highlighted?.buf === b && highlighted.ver === b.ver ? highlighted.range : null;
const previousEdit = H.edited;
H.edited = (b, edit, batch) => {
  previousEdit?.(b, edit, batch);
  const rows = overlays.get(b);
  if (!rows) return;
  if (!edit) { overlays.delete(b); return; }
  const { pos, del, ins } = edit, end = pos + del.length, delta = ins.length - del.length;
  const shifted = new Map<number, Overlay>();
  for (const [lineEnd, row] of rows) {
    const before = end < Math.min(row.start, row.lineStart);
    if (!before && pos <= Math.max(row.end, lineEnd)) continue;
    if (before) { row.start += delta; row.end += delta; row.lineStart += delta; }
    shifted.set(before ? lineEnd + delta : lineEnd, row);
  }
  if (shifted.size) overlays.set(b, shifted); else overlays.delete(b);
};

function origin(b: EdBuffer, at: number) {
  return { file: b.file || `buffer:${b.name}`, line: Ed.lineNoB(b, at), col: at - Ed.bol(b.rope, at) };
}
function position(b: EdBuffer, loc: EdSchemeLocation) {
  if (loc.line < 1 || loc.line > Ed.lineCountB(b)) return null;
  const s = Ed.lineStartB(b, loc.line);
  return Math.min(Ed.eol(b.rope, s), s + Math.max(0, loc.col ?? 0));
}
async function sourceBuffer(file: string) {
  if (file.startsWith('buffer:')) return Ed.getBuffer(file.slice(7));
  const existing = E.buffers.find(b => b.file === file || b.id === file);
  if (existing) return existing;
  const shipped = /^(?:edwin:scm\/|(?:.*\/)?scm\/)?([^/]+\.scm)$/.exec(file);
  if (shipped) {
    const text = Ed.host.config(shipped[1]);
    if (text != null) {
      const b = Ed.getBuffer(shipped[1]);
      if (b) return b;
      const source = Ed.getBufferCreate(`edwin:scm/${shipped[1]}`);
      source.text = text; source.mode = 'scheme-mode'; source.readOnly = true; source.modified = false;
      return source;
    }
  }
  const shared = dev.remoteEvaluate && H.servedFileId?.(file);
  if (shared) return Ed.sync.open(shared).catch(() => null);
  const files = Ed.host.files;
  const local = Ed.openLocalFile(file, false, path =>
    files ? (files.readDisk ? files.readDisk(path) : files.read(path)) : Ed.Store.get(path));
  if (local) return local;
  if (dev.remoteEvaluate && !file.startsWith('edwin/')) return Ed.sync.open(file).catch(() => null);
  return null;
}
async function visitDefinition(loc: EdSchemeLocation) {
  if (!loc.file) return false;
  const pushJump = globalThis.EvilCore?.prepareJump(E.sel!, E.current, E.current.pt);
  const b = await sourceBuffer(loc.file);
  if (!b) return false;
  const p = position(b, loc);
  if (p === null) return false;
  pushJump?.();
  const w = Ed.windowFor(b);
  if (w) Ed.selectWindow(w); else Ed.setWindowBuffer(b);
  b.pt = p; Ed.scheduleRender();
  return true;
}
function highlight(loc: EdSchemeLocation | null) {
  const serial = ++displayedLocation;
  highlighted = null;
  Ed.scheduleRender();
  if (!loc?.file) return;
  void sourceBuffer(loc.file).then(b => {
    if (!b || serial !== displayedLocation) return;
    const p = position(b, loc);
    if (p === null) return;
    const end = Ed.forwardSexp(b.rope, Ed.lexOf(b)!, p);
    highlighted = { buf: b, ver: b.ver, range: [p, Math.max(p + 1, end ?? p + 1)] };
    const w = Ed.windowFor(b) || Ed.popToBuffer(b, false);
    w.pt = p;
    if (E.sel === w) b.pt = p;
    Ed.scheduleRender();
  }).catch(Ed.reportError);
}

/* Pauses and shadow-stack callers both retain the lexical scope paired with their frame. */
interface DebugView { error?: string; frames: SchemeFrame[]; pause?: SchemeStepPause; job?: Evaluation; buf?: EdBuffer }
function isProcedure(value: SchemeValue): value is SchemeProcedure { return typeof value === 'function'; }
let debugView: DebugView | null = null;
function showError(error: string, frames: SchemeFrame[]) {
  if (debugView?.job?.pause) return signal('user-error', 'A Scheme evaluation is paused');
  debugView = { error, frames };
  renderDebug();
}
function frameEnv(index: number) {
  const d = debugView;
  if (index === 0 && d?.pause) return d.pause.environment;
  const f = d?.frames[index - (d.pause ? 1 : 0)], p = f?.proc;
  const scope = f?.scope ?? (isProcedure(p) ? p.scope : null);
  return f?.frame && scope ? new S.Environment(scope, f.frame) : null;
}
function locals(env: SchemeEnvironment | null) {
  const out = new Map<string, SchemeValue>();
  for (let scope = env?.scope, frame = env?.frame; scope && frame; scope = scope.parent, frame = frame[0] as SchemeValue[] | null) {
    for (const [id, slot] of scope.names) {
      const name = S.baseName(id);
      if (name instanceof S.Sym && !out.has(name.name)) out.set(name.name, frame[slot]);
    }
  }
  return out;
}
function special(name: string, mode: string, text: string, show = true) {
  const b = Ed.getBufferCreate(name);
  b.mode = mode; b.evilState = 'motion'; b.readOnly = true;
  b.text = text; b.pt = 0; b.markActive = false; b.modified = false;
  Ed.clearUndo(b);
  if (show) Ed.popToBuffer(b, true);
  Ed.scheduleRender();
  return b;
}
function renderDebug(show = true) {
  const d = debugView;
  if (!d) return;
  const title = d.error ? `Debugger entered: ${d.error}` : `Stopped: ${d.pause?.reason || 'step'}`;
  const rows = [title, '', 'RET locals, e evaluate, v inspect, s step, n over, o out, c continue, q abort', ''];
  const innermost = d.pause?.loc;
  if (d.pause) rows.push(`  0:  ${innermost?.file || '<input>'}:${innermost?.line ?? 1}:${innermost?.col ?? 0}`);
  for (const [i, f] of d.frames.entries()) {
    const p = f.proc, name = isProcedure(p) ? p.procName || 'anonymous' : 'anonymous';
    const args = [...locals(frameEnv(i + (d.pause ? 1 : 0)))].map(([k, v]) => `${k}=${S.writePreview(v, 48)}`).join(' ');
    rows.push(`  ${i + (d.pause ? 1 : 0)}:  (${name}${args ? ' ' + args : ''})${f.loc?.file ? ` at ${f.loc.file}:${f.loc.line}` : ''}`);
  }
  if (d.pause?.locals.size) rows.push('', 'Locals: ' + [...d.pause.locals].map(([k, v]) => `${k}=${S.writePreview(v, 48)}`).join('  '));
  const b = d.buf = special('*Backtrace*', 'backtrace-mode', rows.join('\n') + '\n', show);
  const p = rows.findIndex(row => /^  \d+:/.test(row));
  if (p >= 0) b.pt = Ed.lineStartB(b, p + 1);
}

const INSPECT_PAGE_SIZE = 64;
let inspecting: { value: SchemeValue; page: number }[] = [], parts: [string, SchemeValue][] = [];
let moreParts = false;
function* inspectorParts(target: SchemeValue): IterableIterator<[string, SchemeValue]> {
  if (target instanceof S.Pair) { yield ['car', target.car]; yield ['cdr', target.cdr]; }
  else if (target instanceof S.Record) {
    for (const [i, name] of target.type.fieldNames.entries()) yield [name, target.fields[i]];
  } else if (target instanceof Map) {
    for (const [k, v] of target) yield [S.writePreview(k, 48), v];
  }
}
function renderInspector() {
  const { value: target, page } = inspecting.at(-1) ?? { value: false, page: 0 };
  const offset = page * INSPECT_PAGE_SIZE;
  parts = [];
  moreParts = false;
  if (Array.isArray(target)) { // Random access; don't walk preceding vector pages.
    for (let i = offset; i < Math.min(target.length, offset + INSPECT_PAGE_SIZE); i++) parts.push([String(i), target[i]]);
    moreParts = target.length > offset + parts.length;
  } else {
    let i = 0;
    for (const part of inspectorParts(target)) {
      if (i++ < offset) continue;
      if (parts.length === INSPECT_PAGE_SIZE) { moreParts = true; break; }
      parts.push(part);
    }
  }
  const lines = parts.map(([k, v], i) => `  ${offset + i}:  ${k} = ${S.writePreview(v, 96)}`);
  const b = special('*Inspector*', 'inspector-mode', `Inspector: ${S.writePreview(target)}\n\nPage ${page + 1}${moreParts ? ' (n for more)' : ''}; p previous, RET enters a part, l returns to its parent.\n\n${lines.join('\n')}\n`);
  if (lines.length) b.pt = Ed.lineStartB(b, 5);
}
function inspect(v: SchemeValue) { inspecting = [{ value: v, page: 0 }]; renderInspector(); }
D('inspect', 'OBJECT', 'Inspect OBJECT without printing it in full.', ([x]: SchemeValue[]) => { inspect(x); return S.UNSPEC; });
D('%inspect-nth', 'N', 'Enter part N of the inspector.', ([n]: SchemeValue[]) => {
  const view = inspecting.at(-1), part = view && parts[Number(n) - view.page * INSPECT_PAGE_SIZE];
  if (!part) return signal('user-error', 'No such inspector part');
  inspecting.push({ value: part[1], page: 0 }); renderInspector(); return S.UNSPEC;
});
D('%inspect-pop', '', 'Return to the parent object.', () => {
  if (inspecting.length > 1) inspecting.pop(); renderInspector(); return S.UNSPEC;
});
function inspectorPage(direction: 1 | -1) {
  const view = inspecting.at(-1);
  if (view && (direction === 1 ? moreParts : view.page > 0)) {
    view.page += direction;
    renderInspector();
  }
  return S.UNSPEC;
}
D('%inspect-next', '', 'Show the next inspector page.', () => inspectorPage(1));
D('%inspect-prev', '', 'Show the previous inspector page.', () => inspectorPage(-1));
D('inspector-object', '', 'The object the inspector shows, or #f.', () => inspecting.length ? inspecting.at(-1)!.value : false);

interface Evaluation {
  req: EdSchemeRequest;
  ts: SchemeThreadState;
  parent: Evaluation | null;
  gen: SchemeGen;
  current: EdBuffer;
  pause: SchemeStepPause | null;
  cancelled: boolean;
  waiting: SchemeBlock | null;
  queued: boolean;
  output: string;
}
let running: Evaluation | null = null;
function localEvaluate(req: EdSchemeRequest, environment?: SchemeEnvironment, foreground = false, dynamics?: SchemeThreadState, invoke?: () => SchemeGen) {
  const parent = running;
  if (parent && (!environment || !parent.pause)) return false;
  const ts = new S.ThreadState('interactive Scheme');
  // Ex forms and foreground calls can wait for I/O, but own the command loop:
  // they cannot stop at a breakpoint that needs another command to continue.
  ts.canSuspend = !environment;
  ts.liveEvaluation = !foreground;
  if (ts.canSuspend && req.step) ts.stepper = S.createStepper('into');
  const job: Evaluation = {
    req, ts, parent, gen: dynamics ? S.withThreadDynamics(dynamics, evaluateForms) : evaluateForms(),
    current: req.buf ?? E.current, pause: null, cancelled: false, waiting: null, queued: false, output: '',
  };
  function* evaluateForms(): SchemeGen {
    const port = S.makeOutputPort(text => {
      if (req.output) req.output(text);
      else if (job.output.length < 4096) job.output += text.slice(0, 4096 - job.output.length);
    }, 'live Scheme evaluation');
    const unbind = S.bindDyn(S.currentOutputPort, port), unbindErr = S.bindDyn(S.currentErrorPort, port);
    try {
      if (invoke) return yield* invoke();
      const forms = S.readAll(req.text, req.buf ? origin(req.buf, req.start ?? 0) : {});
      let value: SchemeValue = S.UNSPEC;
      for (const expr of forms) value = yield* S.evalInG(expr, environment);
      const pending = value as unknown as Promise<SchemeValue>;
      if (pending && typeof pending.then === 'function')
        return (yield new S.Block(Promise.resolve(pending), 'the editor operation')) as SchemeValue;
      if (!environment && !foreground) dev.recordDefinitions?.(forms);
      return value;
    } finally { unbindErr(); unbind(); }
  }
  running = job;
  pump(job);
  return true;
}
function finish(job: Evaluation, value: SchemeValue, failure?: { cause: unknown }) {
  Ed.finishLifecycleTask(job.ts);
  running = job.parent;
  if (!running) EdSchemeDev.highlight(null);
  let result: EdSchemeResult;
  try {
    const error = failure?.cause;
    if (job.cancelled || error instanceof S.Interrupt || L.isQuit(error)) result = { quit: true };
    else if (failure) {
      const report = S.liveErrorMessage(error), frames = S.conditionBacktrace(error) || [];
      const debug = () => showError(report, frames);
      lastError = debug;
      result = { error: report, debug };
    } else result = { value, printed: S.writePreview(value), inspect: () => inspect(value) };
  } catch (error) {
    result = { error: S.liveErrorMessage(error) };
  }
  try {
    if (job.output) Ed.message(job.output.trimEnd());
  } finally {
    try { job.req.onResult(result); }
    finally {
      if (job.parent?.cancelled) schedule(job.parent);
      Ed.scheduleRender();
    }
  }
}
function schedule(job: Evaluation) {
  if (running !== job || job.queued) return;
  job.queued = true;
  setTimeout(() => { job.queued = false; pump(job); }, 0);
}
function pump(job: Evaluation, input?: { value: unknown } | { error: unknown }) {
  if (running !== job || job.pause) return;
  const old = S.switchTo(job.ts), before = E.current, selected = E.sel, shown = selected?.buffer, mini = E.mini;
  E.current = job.current.minibuf || E.buffers.includes(job.current) ? job.current : before;
  let r: IteratorResult<unknown, SchemeValue> | undefined, failure: { cause: unknown } | undefined;
  try {
    L.resetOps();
    job.ts.sliceEnd = performance.now() + 8;
    if (job.cancelled && !job.ts.unwinding) {
      job.ts.unwinding = true;
      r = job.gen.throw(new S.Interrupt());
    } else r = input && 'error' in input ? job.gen.throw(input.error) : job.gen.next(input?.value);
  } catch (cause) { failure = { cause }; }
  finally {
    // Lisp retains its current buffer between slices; the input loop sees the actual UI.
    const changedUI = E.sel !== selected || E.sel?.buffer !== shown || E.mini !== mini;
    job.current = E.mini && E.current === E.minibuf && E.mini !== mini ? E.sel?.buffer ?? before : E.current;
    E.current = changedUI ? (E.mini ? E.minibuf : E.sel?.buffer ?? before) : before;
    S.switchTo(old);
  }
  if (!r || r.done) { finish(job, r?.value as SchemeValue, failure); return; }
  const y = r.value;
  if (y instanceof S.StepPause) {
    job.pause = y; debugView = { pause: y, frames: y.frames, job };
    EdSchemeDev.highlight(y.loc);
    renderDebug();
    return;
  }
  if (y instanceof S.Block) {
    job.waiting = y;
    const resumeBlock = (input: { value: unknown } | { error: unknown }) => {
      if (job.waiting !== y) return;
      job.waiting = null;
      pump(job, input);
    };
    y.promise.then(value => resumeBlock({ value }), error => resumeBlock({ error }));
  } else schedule(job);
  Ed.scheduleRender();
}
function clearDebug(view: DebugView, close: boolean) {
  if (debugView !== view) return;
  debugView = null;
  EdSchemeDev.highlight(null);
  if (close && view.buf === E.current) L.call('quit-window');
}
function cancel(job: Evaluation, close = true) {
  if (job.cancelled) return;
  job.cancelled = true;
  Ed.cancelLifecycleTask(job.ts);
  job.waiting = null;
  job.pause = null;
  const view = debugView?.job === job ? debugView : null;
  if (view) clearDebug(view, false);
  if (running?.parent === job) cancel(running);
  // Let a queued keyboard quit clear a prefix/minibuffer before its debugger popup closes.
  if (close && view?.buf) setTimeout(() => {
    if (!debugView && view.buf === E.current) L.call('quit-window');
  }, 0);
  schedule(job);
}
function resume(mode: SchemeStepMode | 'abort') {
  const view = debugView, job = view?.job, pause = job?.pause;
  if (!view || !job || !pause) {
    if (mode === 'abort') { if (view) clearDebug(view, true); return; }
    return signal('user-error', 'No Scheme evaluation is paused');
  }
  if (mode === 'abort') cancel(job);
  else {
    if (running !== job) return signal('user-error', 'A debugger evaluation is already running');
    pause.step(mode);
    job.pause = null;
    schedule(job);
    clearDebug(view, true);
  }
}
function interrupt() {
  if (!running) return EdSchemeDev.remoteInterrupt?.() ?? false;
  cancel(running);
  return true;
}
const priorBufferKilled = H.bufferKilled;
H.bufferKilled = b => {
  priorBufferKilled?.(b);
  const view = debugView;
  if (view?.buf === b && view.job?.pause) cancel(view.job, false);
};
D('debugger-locals', 'FRAME', 'Return the lexical locals in FRAME.', ([n]: SchemeValue[]) =>
  S.listOf([...locals(frameEnv(Number(n)))].map(([name, value]) => S.cons(intern(name), value))));
D('debugger-eval', 'FRAME FORM', 'Evaluate FORM in FRAME.', ([n, form]: SchemeValue[]) => {
  const environment = frameEnv(Number(n)) ?? S.globalEnvironment, ts = debugView?.job?.ts;
  return ts ? S.driveSync(S.withThreadDynamics(ts, () => S.evalInG(form, environment))) : S.evalIn(form, environment);
});
D('%debugger-eval-local', 'FRAME FORM', 'Evaluate FORM cooperatively in the local debugger.', ([n, form]: SchemeValue[]) => {
  const environment = frameEnv(Number(n)) ?? S.globalEnvironment;
  const ok = localEvaluate({ text: S.write(form), onResult: r => Ed.message(r.quit ? 'Quit' : r.error ?? r.printed ?? '') }, environment, false, debugView?.job?.ts);
  if (!ok) signal('user-error', 'A Scheme evaluation is already running');
  return S.UNSPEC;
});
D('debugger-step-mode', 'MODE', 'Resume the paused evaluation with MODE.', ([mode]: SchemeValue[]) => { resume((mode as SchemeSym).name as SchemeStepMode); return S.UNSPEC; });
D('debugger-continue', '', 'Continue the paused evaluation.', () => { resume('continue'); return S.UNSPEC; });
D('debugger-abort', '', 'Abort a paused evaluation or close an error snapshot.', () => { resume('abort'); return S.UNSPEC; });
D('debugger-invoke-restart', 'INDEX', 'Aborts the paused evaluation for index zero.', ([n]: SchemeValue[]) => {
  if (n !== 0) return signal('user-error', 'No such restart'); resume('abort'); return intern('abort');
});
D('%debugger-refresh', '', 'Refresh the current debugger view.', () => { renderDebug(false); return S.UNSPEC; });
D('%threads-text', '', 'The status of the local evaluator and its worker pool.', () => {
  const { alive, size, busy, queued } = globalThis.EdPool.stats();
  return `Local Scheme evaluator: ${running?.pause ? 'paused' : running ? 'active' : 'idle'}\n` +
    `Worker pool: ${alive}/${size} workers, ${queued} jobs queued\n` +
    (Array.isArray(busy) && busy.length ? `Busy worker slots: ${busy.join(', ')}\n` : '');
});
D('room-internal', '', 'Buffer count and text size in this frame.', () => S.listOf([
  S.cons(intern('buffers'), E.buffers.length),
  S.cons(intern('chars'), E.buffers.reduce((n, b) => n + b.rope.length, 0)),
]));

/* Commands return to the input loop as soon as the first slice runs. No command awaits a
   runaway computation, so the ordinary keyboard queue can still deliver C-g. */
const dev: EdSchemeDevelopment = {
  evaluate(req) {
    if (!dev.remoteEvaluate) return localEvaluate(req);
    let output = '';
    return dev.remoteEvaluate({
      ...req,
      output: req.output ?? (s => { if (output.length < 4096) output += s.slice(0, 4096 - output.length); }),
      onResult(result) {
        if (output) Ed.message(output.trimEnd());
        if (result.error && result.debug) lastError = result.debug;
        req.onResult(result);
      },
    });
  },
  callLocally(proc, args) {
    const { promise, resolve, reject } = Promise.withResolvers<SchemeValue>();
    const started = localEvaluate({ text: '', onResult(r) {
      if (r.quit) reject(new S.SchemeError('quit', 'Quit', []));
      else if (r.error !== undefined) reject(new S.SchemeError('user-error', r.error, []));
      else resolve(r.value);
    } }, undefined, true, undefined, () => S.applyG(proc, args));
    if (!started) signal('user-error', 'A Scheme evaluation is already running');
    return promise;
  },
  interrupt, highlight, visitDefinition,
};
globalThis.EdSchemeDev = dev;
H.interruptEvaluation = () => { interrupt(); };
CMD('scheme-debug-last-error', '', '', 'Open the debugger on the most recent failed evaluation.', () => {
  if (!lastError) return signal('user-error', 'No Scheme evaluation error');
  lastError(); return false;
});

function lastSexp(b: EdBuffer): Source {
  const end = H.sexpEnd?.(b) ?? b.pt;
  const start = Ed.backwardSexp(b.rope, Ed.lexOf(b)!, end);
  if (start === null || start === end) return signal('scan-error', 'No expression before point');
  return { buf: b, start, end };
}
function topLevel(b: EdBuffer, point = b.pt): Source {
  const r = S.reader(b.text); let last: Source | undefined;
  while (!r.done) {
    const start = r.pos;
    r.form();
    const end = r.pos;
    if (point <= end) return { buf: b, start, end };
    last = { buf: b, start, end };
  }
  if (last && /^\s*$/.test(b.rope.slice(last.end, point))) return last;
  return signal('scan-error', 'No top-level form at or after point');
}
function annotate(b: EdBuffer, start: number, end: number, anchor: number, text: string, error = false) {
  let rows = overlays.get(b);
  if (!rows) overlays.set(b, rows = new Map());
  const oneLine = text.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '�');
  rows.set(Ed.eol(b.rope, anchor), { start, end, lineStart: Ed.bol(b.rope, anchor), text: `  ⇒ ${oneLine.length > 160 ? oneLine.slice(0, 159) + '…' : oneLine}`, error });
  Ed.scheduleRender();
}
function sourceEval(b: EdBuffer, range: () => Source, insert?: 'inline' | 'line', step = false, whole = false) {
  let src: Source;
  try { src = range(); }
  catch (e) {
    const report = S.liveErrorMessage(e);
    annotate(b, Ed.bol(b.rope, b.pt), Ed.eol(b.rope, b.pt), b.pt, report, true); Ed.message(report);
    lastError = () => showError(report, []);
    return false;
  }
  if (insert) Ed.checkRO(b);
  const { start, end } = src, text = b.rope.slice(start, end), ver = b.ver;
  let tail = end;
  while (tail > start && /\s/.test(b.rope.charAt(tail - 1))) --tail;
  const anchor = Math.max(start, tail - 1);
  if (!dev.evaluate({ text, buf: b, start, step, onResult(r) {
    if (r.quit) { Ed.message('Quit'); return; }
    const same = E.buffers.includes(b) && b.ver === ver;
    if (r.error !== undefined) {
      if (same) annotate(b, start, end, anchor, r.error, true);
      Ed.message(r.error); return;
    }
    const printed = r.printed ?? S.writePreview(r.value);
    if (insert && same) {
      const save = E.current; E.current = b;
      try { Ed.runCallback(() => { b.pt = end; Ed.insertText(b, insert === 'line' ? `\n${printed}\n` : printed); }); }
      finally { E.current = save; }
    } else if (!insert && same) annotate(b, start, end, anchor, printed);
    Ed.message(whole ? `${printed} — Evaluated ${b.name}` : printed);
  } })) signal('user-error', 'A Scheme evaluation is already running');
  return false;
}
CMD('eval-last-sexp', 'P', '[INSERT]', 'Evaluate the expression before point. With a prefix, insert its value.', ([ins]: SchemeValue[]) => sourceEval(E.current, () => lastSexp(E.current), L.truthy(ins) ? 'inline' : undefined));
CMD('eval-print-last-sexp', '*', '', 'Evaluate the expression before point and insert its value on a fresh line.', () => sourceEval(E.current, () => lastSexp(E.current), 'line'));
CMD('eval-defun', 'P', '[INSERT]', 'Evaluate the top-level form at point. With a prefix, insert its value.', ([ins]: SchemeValue[]) => sourceEval(E.current, () => topLevel(E.current), L.truthy(ins) ? 'inline' : undefined));
D('%eval-widget-form', 'offset', 'Evaluate the top-level Scheme form containing the widget at OFFSET.', ([offset]: SchemeValue[]) =>
  sourceEval(E.current, () => topLevel(E.current, S.int(offset))));
CMD('eval-region', 'r\nP', 'START END [INSERT]', 'Evaluate every form in the region. With a prefix, insert its final value.', ([a, z, ins]: SchemeValue[]) => {
  const b = E.current, n = b.rope.length;
  const p = Math.max(0, Math.min(n, S.int(a) - 1)), q = Math.max(0, Math.min(n, S.int(z) - 1));
  b.markActive = false;
  return sourceEval(b, () => ({ buf: b, start: Math.min(p, q), end: Math.max(p, q) }), L.truthy(ins) ? 'inline' : undefined);
});
CMD('eval-buffer', async () => [false, E.prefixArg ?? false], '[BUFFER INSERT]', 'Evaluate the buffer. With a prefix, insert its final value.', ([arg, ins]: SchemeValue[]) => {
  const b = Ed.toBuffer(arg ?? false);
  return sourceEval(b, () => ({ buf: b, start: 0, end: b.rope.length }), L.truthy(ins) ? 'inline' : undefined, false, true);
});
CMD('scheme-step-form', '', '', 'Evaluate the top-level form at point, stopping before its first expression.', () => sourceEval(E.current, () => topLevel(E.current), undefined, true));
CMD('scheme-send-form', '', '', 'Send the top-level form at point to the Scheme REPL.', () => {
  const { buf, start, end } = topLevel(E.current);
  if (!dev.send) return signal('user-error', 'Scheme REPL is not loaded');
  dev.send({ buf, start, text: buf.rope.slice(start, end) });
  return false;
});
function evalEcho(text: string, local = false) {
  const request: EdSchemeRequest = { text, onResult: r => Ed.message(r.quit ? 'Quit' : r.error ?? r.printed ?? S.writePreview(r.value)) };
  if (!(local ? localEvaluate(request) : dev.evaluate(request))) signal('user-error', 'A Scheme evaluation is already running');
  return false;
}
D('%eval-scheme-in-frame', 'TEXT', 'Evaluate Scheme TEXT in the frame and show its result.', ([text]: SchemeValue[]) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (!localEvaluate({ text: S.str(text), onResult(r) {
    Ed.message(r.quit ? 'Quit' : r.error ?? r.printed ?? '');
    resolve();
  } }, undefined, true)) signal('user-error', 'A Scheme evaluation is already running');
  return promise;
});
CMD('eval-expression', 'xEval: ', 'FORM', 'Evaluate FORM and show its value.', ([form]: SchemeValue[]) => evalEcho(S.write(form)));
CMD('eval-in-frame', 'xEval in frame: ', 'FORM', 'Evaluate FORM in this frame, not on its daemon.', ([form]: SchemeValue[]) => evalEcho(S.write(form), true));
D('%inspect-eval-local', 'FORM', 'Evaluate FORM cooperatively and inspect its result.', ([form]: SchemeValue[]) => {
  if (!localEvaluate({ text: S.write(form), onResult: r => {
    if (r.inspect) r.inspect(); else Ed.message(r.error ?? 'Quit');
  } })) signal('user-error', 'A Scheme evaluation is already running');
  return S.UNSPEC;
});

/* The command form is resolved by name, so named breakpoints follow a redefinition. */
for (const [command, fn, doc] of [
  ['scheme-breakpoint', 'breakpoint', 'Break when the named procedure is called.'],
  ['scheme-clear-breakpoint', 'clear-breakpoint', 'Remove a procedure breakpoint.'],
  ['scheme-trace', 'trace', 'Log calls and returns of a named procedure.'],
  ['scheme-untrace', 'untrace', 'Stop tracing a named procedure.'],
]) CMD(command, 'aProcedure: ', 'PROCEDURE', doc, ([name]: SchemeValue[]) => evalEcho(`(${fn} ${S.write(S.list(intern('quote'), name))})`));

/* Help at point and introspection. This uses the bound procedure object, not source regexps. */
function signature(name: string, proc: SchemeProcedure) {
  const args = proc.params;
  return typeof args === 'string' || args === undefined ? `(${name}${args ? ' ' + args : ''})` : S.writePreview(S.cons(intern(name), args as SchemeValue));
}
function definition(name: string) {
  return S.sourceLocation(L.get(name)) ?? S.macros.get(name)?.loc;
}
D('find-definition-location', 'NAME', 'Return (file line kind column) for NAME.', ([x]: SchemeValue[]) => {
  const name = x instanceof S.Sym ? x.name : S.str(x), f = L.get(name), macro = S.macros.has(name);
  if (!macro && !isProcedure(f)) return false;
  const loc = definition(name);
  return S.list(loc?.file || false, loc?.line ?? false, intern(macro ? 'macro' : isProcedure(f) && f.scope ? 'procedure' : 'primitive'), loc?.col ?? 0);
});
D('%visit-definition', 'FILE LINE [COL]', 'Visit a definition in the frame.', ([file, line, col]: SchemeValue[]) =>
  visitDefinition({ file: S.str(file), line: S.int(line), col: col === undefined ? 0 : S.int(col) }).then(ok => { if (!ok) Ed.message(`Definition: ${file}:${line}`); return ok; }));
D('%show-special', 'NAME TEXT', 'Display a read-only buffer with TEXT.', ([name, text]: SchemeValue[]) => special(S.str(name), 'special-mode', S.str(text)));
D('%apropos-text', 'PATTERN', 'List names and documentation matching PATTERN.', ([pat]: SchemeValue[]) => {
  let re: RegExp;
  try { re = new RegExp(S.str(pat), 'i'); } catch (e) { return signal('user-error', (e as Error).message); }
  const rows = [`Apropos: ${pat}`, ''];
  const names = new Set([...S.globals.keys(), ...S.macros.keys()]);
  for (const name of [...names].sort()) {
    if (!re.test(name)) continue;
    const f = L.get(name), macro = S.macros.has(name);
    if (f === undefined && !macro) continue;
    const kind = macro ? 'macro' : isProcedure(f) ? f.interactive === undefined ? 'function' : 'command' : 'variable';
    const doc = (isProcedure(f) ? f.doc : S.gdoc.get(name))?.split('\n')[0];
    rows.push(`${name}  ${kind}${doc ? '  ' + doc : ''}`);
  }
  return rows.join('\n') + '\n';
});

const symChar = /[^\s()[\]{}";'`,]/;
function callAtPoint(b: EdBuffer, includeOpening = false) {
  const r = b.rope, cls = Ed.lexOf(b)!;
  const onOpening = includeOpening && cls[b.pt] === Ed.C.PAR && r.charCodeAt(b.pt) === 40;
  const open = onOpening ? b.pt : Ed.upList(r, cls, b.pt);
  if (open === null) return null;
  let start = open + 1;
  while (/\s/.test(r.charAt(start))) ++start;
  let end = start;
  while (r.charAt(end) && symChar.test(r.charAt(end))) ++end;
  return start < end && (onOpening || end <= b.pt) ? r.slice(start, end) : null;
}
function nameAtPoint(b: EdBuffer) {
  const r = b.rope;
  let start = b.pt, end = start;
  while (start > 0 && symChar.test(r.charAt(start - 1))) --start;
  while (r.charAt(end) && symChar.test(r.charAt(end))) ++end;
  const name = r.slice(start, end);
  return typeof L.get(name) === 'function' || S.macros.has(name) ? name : callAtPoint(b, true) || name;
}
interface Documentation { args?: string; doc?: string; file?: string | null; line?: number | null; col?: number | null }
async function remoteDoc(name: string) {
  if (!dev.remoteEvaluate) return null;
  const r = await Ed.sync.call({ cmd: 'scheme-documentation', args: [name] });
  if (r.error) return null;
  return (r.value ?? null) as Documentation | null;
}
async function atPoint(doc: boolean) {
  const name = nameAtPoint(E.current);
  if (!name) return signal('user-error', 'No Scheme name at point');
  const f = L.get(name), local = definition(name);
  const remote = !isProcedure(f) || !f.doc || !local?.file ? await remoteDoc(name) : null;
  const loc = (local?.file ? local : remote?.file && remote.line ? { file: remote.file, line: remote.line, col: remote.col ?? 0 } : null);
  const found = loc ? await visitDefinition(loc) : false;
  if (doc) {
    const args = isProcedure(f) ? signature(name, f) : remote?.args ? `(${name} ${remote.args})` : name;
    const body = (isProcedure(f) ? f.doc : S.gdoc.get(name)) || remote?.doc || 'Not documented.';
    special('*Help*', 'special-mode', `${args}\n\n${body}\n${loc?.file ? `\n${loc.file}:${loc.line}\n` : ''}`, false);
    Ed.popToBuffer(Ed.getBuffer('*Help*')!, false);
  }
  if (!found) Ed.message(loc ? `Definition: ${loc.file}:${loc.line}` : `No source location for ${name}`);
  return false;
}
CMD('scheme-help-at-point', '', '', 'Show full documentation for the Scheme name at point and visit its definition.', () => atPoint(true));
CMD('scheme-find-definition-at-point', '', '', 'Visit the definition of the Scheme name at point.', () => atPoint(false));

const previousPost = H.postCommand;
let pendingHint: string | null = null;
let hintTimer: number | undefined;
const LIVE_HINT_SYNC_LIMIT = 32 * 1024;  // UTF-16 units; a single form can span the whole buffer.
H.postCommand = (def, b, failed) => {
  previousPost?.(def, b, failed);
  if (failed || E.mini || E.echo || Ed.lispDialect(b) !== 'scheme' || L.cmdSym(def) !== intern('self-insert-command')) return;
  if (b.rope.length <= LIVE_HINT_SYNC_LIMIT) { showCallHint(b); return; }
  clearTimeout(hintTimer);
  const { ver, pt } = b;
  // Automatic hints must not re-lex an arbitrarily large form on every keystroke.
  hintTimer = setTimeout(() => {
    hintTimer = undefined;
    if (E.current !== b || b.ver !== ver || b.pt !== pt || E.mini || E.echo || Ed.lispDialect(b) !== 'scheme') return;
    showCallHint(b);
    if (E.echo) Ed.scheduleRender();
  }, 120);
};
function showCallHint(b: EdBuffer) {
  const name = callAtPoint(b);
  if (!name) return;
  const f = L.get(name);
  if (isProcedure(f)) E.echo = signature(name, f);
  else if (dev.remoteEvaluate && pendingHint !== name) {
    pendingHint = name;
    void remoteDoc(name).then(d => {
      if (pendingHint === name && d?.args !== undefined && E.current === b && !E.echo && callAtPoint(b) === name) {
        E.echo = `(${name}${d.args ? ' ' + d.args : ''})`; Ed.scheduleRender();
      }
    }).finally(() => { if (pendingHint === name) pendingHint = null; });
  }
}
})();
