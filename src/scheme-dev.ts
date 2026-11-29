/* Live Scheme commands and the desktop evaluation scheduler. The daemon uses the same
   request interface but runs on its own scheduler (sync.ts). */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, L = globalThis.L, S = L.S;
const { CMD, D, intern, signal } = L;

type Source = { buf: EdBuffer; start: number; end: number };
type Overlay = { start: number; text: string; error: boolean };
const overlays = new WeakMap<EdBuffer, Map<number, Overlay>>();
let highlighted: { buf: EdBuffer; ver: number; range: [number, number] } | null = null;
let displayedLocation = 0;
let lastError: (() => void) | undefined;

H.lineAdornments = b => overlays.get(b);
H.schemeHighlight = b => highlighted?.buf === b && highlighted.ver === b.ver ? highlighted.range : null;
const previousEdit = H.edited;
H.edited = (b, edit) => {
  previousEdit?.(b, edit);
  const rows = overlays.get(b);
  if (!rows) return;
  if (!edit) { overlays.delete(b); return; }
  const { pos, del, ins } = edit, end = pos + del.length, delta = ins.length - del.length;
  const shifted = new Map<number, Overlay>();
  for (const [e, row] of rows) {
    if (pos <= e && end >= row.start) continue;
    if (end < row.start) shifted.set(e + delta, { ...row, start: row.start + delta });
    else shifted.set(e, row);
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
  const b = await sourceBuffer(loc.file);
  if (!b) return false;
  const p = position(b, loc);
  if (p === null) return false;
  globalThis.EvilCore?.pushJump(E.current, E.current.pt);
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

/* A paused expression has its full lexical environment; older frames use their procedure's
   environment and the live frame held by the shadow stack. Error snapshots share the view. */
interface DebugView { error?: string; frames: SchemeFrame[]; pause?: SchemeStepPause }
function isProcedure(value: SchemeValue): value is SchemeProcedure { return typeof value === 'function'; }
let debugView: DebugView | null = null;
function frameEnv(index: number) {
  const d = debugView;
  if (index === 0 && d?.pause) return d.pause.environment;
  const f = d?.frames[index - (d.pause ? 1 : 0)], p = f?.proc;
  return f?.frame && isProcedure(p) && p.scope ? new S.Environment(p.scope, f.frame) : null;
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
  const b = special('*Backtrace*', 'backtrace-mode', rows.join('\n') + '\n', show);
  const p = rows.findIndex(row => /^  \d+:/.test(row));
  if (p >= 0) b.pt = Ed.lineStartB(b, p + 1);
}

let inspecting: SchemeValue[] = [], parts: [string, SchemeValue][] = [];
function renderInspector() {
  const target = inspecting.at(-1);
  parts = [];
  if (target instanceof S.Pair) parts.push(['car', target.car], ['cdr', target.cdr]);
  else if (Array.isArray(target)) for (let i = 0; i < Math.min(target.length, 500); ++i) parts.push([String(i), target[i]]);
  else if (target instanceof S.Record) for (const [i, name] of target.type.fieldNames.entries()) parts.push([name, target.fields[i]]);
  else if (target instanceof Map) for (const [k, v] of target) {
    parts.push([S.writePreview(k, 48), v]);
    if (parts.length >= 500) break;
  }
  const lines = parts.map(([k, v], i) => `  ${i}:  ${k} = ${S.writePreview(v, 96)}`);
  const b = special('*Inspector*', 'inspector-mode', `Inspector: ${S.writePreview(target)}\n\nRET enters a part; l returns to its parent.\n\n${lines.join('\n')}\n`);
  if (lines.length) b.pt = Ed.lineStartB(b, 5);
}
function inspect(v: SchemeValue) { inspecting = [v]; renderInspector(); }
D('inspect', 'OBJECT', 'Inspect OBJECT without printing it in full.', ([x]: SchemeValue[]) => { inspect(x); return S.UNSPEC; });
D('%inspect-nth', 'N', 'Enter part N of the inspector.', ([n]: SchemeValue[]) => {
  const part = parts[Number(n)]; if (!part) return signal('user-error', 'No such inspector part');
  inspecting.push(part[1]); renderInspector(); return S.UNSPEC;
});
D('%inspect-pop', '', 'Return to the parent object.', () => {
  if (inspecting.length > 1) inspecting.pop(); renderInspector(); return S.UNSPEC;
});

interface Evaluation {
  req: EdSchemeRequest;
  ts: SchemeThreadState;
  parent: Evaluation | null;
  gen: SchemeGen;
  pause: SchemeStepPause | null;
  cancelled: boolean;
  waiting: boolean;
  output: string;
}
let running: Evaluation | null = null;
function localEvaluate(req: EdSchemeRequest, environment?: SchemeEnvironment, foreground = false) {
  const parent = running;
  if (parent && (!environment || !parent.pause)) return false;
  const ts = new S.ThreadState('interactive Scheme');
  ts.canSuspend = !environment && !foreground;
  ts.liveEvaluation = ts.canSuspend;
  if (ts.liveEvaluation && (req.step || S.needsStepper(req.text))) ts.stepper = S.createStepper(req.step ? 'into' : 'continue');
  const job: Evaluation = { req, ts, parent, gen: evaluateForms(), pause: null, cancelled: false, waiting: false, output: '' };
  function* evaluateForms(): SchemeGen {
    const port = S.makeOutputPort(text => {
      if (req.output) req.output(text);
      else if (job.output.length < 4096) job.output += text.slice(0, 4096 - job.output.length);
    }, 'live Scheme evaluation');
    const unbind = S.bindDyn(S.currentOutputPort, port), unbindErr = S.bindDyn(S.currentErrorPort, port);
    try {
      const forms = S.readAll(req.text, req.buf ? origin(req.buf, req.start ?? 0) : {});
      let value: SchemeValue = S.UNSPEC;
      for (const expr of forms) value = yield* S.evalInG(expr, environment);
      const pending = value as unknown as Promise<SchemeValue>;
      if (pending && typeof pending.then === 'function')
        return (yield new S.Block(Promise.resolve(pending), 'the editor operation')) as SchemeValue;
      return value;
    } finally { unbindErr(); unbind(); }
  }
  running = job;
  pump(job);
  return true;
}
function finish(job: Evaluation, value: SchemeValue, error?: unknown) {
  running = job.parent;
  if (!running) EdSchemeDev.highlight(null);
  if (job.output) Ed.message(job.output.trimEnd());
  if (job.cancelled || error instanceof S.Interrupt || L.isQuit(error)) { job.req.onResult({ quit: true }); return; }
  if (error !== undefined) {
    const report = Ed.errorText(error), frames = S.conditionBacktrace(error) || [];
    const debug = () => { debugView = { error: report, frames }; renderDebug(); };
    lastError = debug;
    job.req.onResult({ error: report, debug });
  } else job.req.onResult({ value, printed: S.writePreview(value), inspect: () => inspect(value) });
  Ed.scheduleRender();
}
function pump(job: Evaluation, input?: { value: unknown } | { error: unknown }) {
  if (running !== job || job.pause) return;
  const old = S.switchTo(job.ts), before = E.current, selected = E.sel;
  const b = job.req.buf;
  const context = b && E.buffers.includes(b) ? b : before;
  E.current = context;
  let r: IteratorResult<unknown, SchemeValue> | undefined, failure: unknown;
  L.resetOps();
  job.ts.sliceEnd = performance.now() + 8;
  try {
    r = job.cancelled ? job.gen.throw(new S.Interrupt()) : input && 'error' in input ? job.gen.throw(input.error) : job.gen.next(input?.value);
  } catch (e) { failure = e; }
  finally {
    S.switchTo(old);
    if (E.sel === selected && E.current === context && E.sel?.buffer !== context) E.current = before;
  }
  if (!r || r.done) { finish(job, r?.value as SchemeValue, failure); return; }
  const y = r.value;
  if (y instanceof S.StepPause) {
    job.pause = y; debugView = { pause: y, frames: y.frames };
    EdSchemeDev.highlight(y.loc);
    renderDebug();
    return;
  }
  if (y instanceof S.Block) {
    job.waiting = true;
    y.promise.then(value => { job.waiting = false; pump(job, { value }); }, error => { job.waiting = false; pump(job, { error }); });
  } else setTimeout(() => pump(job), 0);
  Ed.scheduleRender();
}
function resume(mode: SchemeStepMode | 'abort') {
  const job = running, pause = job?.pause;
  if (!job || !pause) {
    if (mode === 'abort') { debugView = null; L.call('quit-window'); return; }
    return signal('user-error', 'No Scheme evaluation is paused');
  }
  if (mode === 'abort') job.cancelled = true; else pause.step(mode);
  job.pause = null; debugView = null; EdSchemeDev.highlight(null);
  if (E.current.name === '*Backtrace*') L.call('quit-window');
  setTimeout(() => pump(job), 0);
}
function interrupt() {
  if (running) {
    const job = running;
    job.cancelled = true;
    if (job.pause) resume('abort');
    else if (job.waiting) setTimeout(() => pump(job), 0);
    return true;
  }
  return EdSchemeDev.remoteInterrupt?.() ?? false;
}
D('debugger-locals', 'FRAME', 'Return the lexical locals in FRAME.', ([n]: SchemeValue[]) =>
  S.listOf([...locals(frameEnv(Number(n)))].map(([name, value]) => S.cons(intern(name), value))));
D('debugger-eval', 'FRAME FORM', 'Evaluate FORM in FRAME.', ([n, form]: SchemeValue[]) => S.evalIn(form, frameEnv(Number(n)) ?? S.globalEnvironment));
D('%debugger-eval-local', 'FRAME FORM', 'Evaluate FORM cooperatively in the local debugger.', ([n, form]: SchemeValue[]) => {
  const environment = frameEnv(Number(n)) ?? S.globalEnvironment;
  const ok = localEvaluate({ text: S.write(form), onResult: r => Ed.message(r.quit ? 'Quit' : r.error ?? r.printed ?? '') }, environment);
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
  interrupt, highlight, visitDefinition,
};
globalThis.EdSchemeDev = dev;
function interruptKey() {
  // A host operation may have asked the minibuffer a question of its own.
  if (E.mini && running?.waiting) return false;
  if (!interrupt()) return false;
  E.echo = 'Interrupting Scheme…'; Ed.scheduleRender();
  return true;
}
H.interruptEvaluation = interruptKey;
const previousBeforeKey = H.beforeKey;
H.beforeKey = k => {
  if (k === 'C-g' && interruptKey()) return true;
  return previousBeforeKey?.(k);
};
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
function topLevel(b: EdBuffer): Source {
  const r = S.reader(b.text); let last: Source | undefined;
  while (!r.done) {
    const start = r.pos;
    r.form();
    const end = r.pos;
    if (b.pt <= end) return { buf: b, start, end };
    last = { buf: b, start, end };
  }
  if (last && /^\s*$/.test(b.rope.slice(last.end, b.pt))) return last;
  return signal('scan-error', 'No top-level form at or after point');
}
function annotate(b: EdBuffer, at: number, text: string, error = false) {
  const start = Ed.bol(b.rope, at), end = Ed.eol(b.rope, at);
  let rows = overlays.get(b);
  if (!rows) overlays.set(b, rows = new Map());
  const oneLine = text.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '�');
  rows.set(end, { start, text: `  ⇒ ${oneLine.length > 160 ? oneLine.slice(0, 159) + '…' : oneLine}`, error });
  Ed.scheduleRender();
}
function sourceEval(b: EdBuffer, range: () => Source, insert?: 'inline' | 'line', step = false, whole = false) {
  let src: Source;
  try { src = range(); }
  catch (e) {
    const report = Ed.errorText(e);
    annotate(b, b.pt, report, true); Ed.message(report);
    lastError = () => { debugView = { error: report, frames: [] }; renderDebug(); };
    return false;
  }
  if (insert) Ed.checkRO(b);
  const { start, end } = src, text = b.rope.slice(start, end), ver = b.ver;
  let tail = end;
  while (tail > start && /\s/.test(b.rope.charAt(tail - 1))) --tail;
  if (!dev.evaluate({ text, buf: b, start, step, onResult(r) {
    if (r.quit) { Ed.message('Quit'); return; }
    const same = E.buffers.includes(b) && b.ver === ver;
    if (r.error !== undefined) {
      if (same) annotate(b, Math.max(start, tail - 1), r.error, true);
      Ed.message(r.error); return;
    }
    const printed = r.printed ?? S.writePreview(r.value);
    if (insert && same) {
      const save = E.current; E.current = b;
      try { Ed.runCallback(() => { b.pt = end; Ed.insertText(b, insert === 'line' ? `\n${printed}\n` : printed); }); }
      finally { E.current = save; }
    } else if (!insert && same) annotate(b, Math.max(start, tail - 1), printed);
    Ed.message(whole ? `${printed} — Evaluated ${b.name}` : printed);
  } })) signal('user-error', 'A Scheme evaluation is already running');
  return false;
}
CMD('eval-last-sexp', 'P', '[INSERT]', 'Evaluate the expression before point. With a prefix, insert its value.', ([ins]: SchemeValue[]) => sourceEval(E.current, () => lastSexp(E.current), L.truthy(ins) ? 'inline' : undefined));
CMD('eval-print-last-sexp', '*', '', 'Evaluate the expression before point and insert its value on a fresh line.', () => sourceEval(E.current, () => lastSexp(E.current), 'line'));
CMD('eval-defun', 'P', '[INSERT]', 'Evaluate the top-level form at point. With a prefix, insert its value.', ([ins]: SchemeValue[]) => sourceEval(E.current, () => topLevel(E.current), L.truthy(ins) ? 'inline' : undefined));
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
  return S.sourceLocation(L.get(name)) ?? S.sourceLocation(S.macros.get(name)?.src);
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
H.postCommand = (def, b, failed) => {
  previousPost?.(def, b, failed);
  if (failed || E.mini || E.echo || !Ed.isLisp(b) || L.cmdSym(def) !== intern('self-insert-command')) return;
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
};
})();
