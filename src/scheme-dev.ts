/* Live Scheme commands and the desktop evaluation scheduler. The daemon uses the same
   request interface but runs on its own scheduler (sync.ts). */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, L = globalThis.L, S = L.S;
const { CMD, D, intern, signal } = L;

// Handles contain no host data. A render may only redeem handles issued in its own
// checked call; retaining one in the shared image retains neither the stop nor its values.
const DEBUG_FRAME_PAGE = 32;
type PageRead = (key: SchemeValue) => SchemeValue;
let debugRead: PageRead | undefined;
class PageKey { __print() { return '#<debugger-page>'; } }
function withDebugPage<T>(facts: Iterable<EdDebugFact>, render: (key: SchemeValue) => T, check: () => void): T {
  const handles = new Map<SchemeValue, () => SchemeValue>(), prior = debugRead;
  const owner = S.threadState;
  let remaining = 64;
  const issue = (read: () => SchemeValue) => { const key = new PageKey(); handles.set(key, read); return key; };
  function page(rows: Iterator<EdDebugFact>, depth: number, head?: IteratorResult<EdDebugFact>): SchemeValue {
    const result: SchemeValue[] = [];
    let it = head ?? rows.next();
    while (!it.done && result.length < DEBUG_FRAME_PAGE) {
      const { fields, children } = it.value;
      result.push([fields.map(v => typeof v === 'string' ? v.slice(0, 256).replace(/[\r\n\u2028\u2029]/g, ' ') : v),
        children && depth < 8 ? issue(() => page(children()[Symbol.iterator](), depth + 1)) : false]);
      it = rows.next();
    }
    return [result, it.done ? false : issue(() => page(rows, depth, it))];
  }
  debugRead = key => {
    check();
    if (owner !== S.threadState) return signal('user-error', 'Debugger page belongs to another layout');
    const read = handles.get(key);
    if (!read || remaining-- <= 0) return signal('user-error', 'Invalid or exhausted debugger page');
    handles.delete(key);
    return read();
  };
  try { check(); const answer = render(issue(() => page(facts[Symbol.iterator](), 0))); check(); return answer; }
  finally { debugRead = prior; }
}
D('debugger-page', 'HANDLE', 'Read a bounded frame, local or part page inside its checked debugger layout call.',
  ([key]: SchemeValue[]) => debugRead ? debugRead(key) : signal('user-error', 'No active debugger page'));
function debugLocal(name: string, value: SchemeValue, limit: number): EdDebugFact {
  return { fields: [name, S.debugText(value, limit)], children: function* () {
    for (const [k, child] of S.debugParts(value)) yield debugLocal(k, child, limit);
  } };
}
function debugLines(value: SchemeValue, count: number): string[] {
  if (!S.debugVector(value) || value.length !== count || count > DEBUG_FRAME_PAGE) return signal('user-error', 'Invalid debugger row count');
  const lines: string[] = [];
  for (let i = 0; i < count; ++i) {
    const line: unknown = Object.getOwnPropertyDescriptor(value, i)?.value;
    if (typeof line !== 'string' || line.length > 8192 || /[\r\n\u2028\u2029]/.test(line))
      return signal('user-error', 'Invalid debugger row text');
    lines.push(line);
  }
  return lines;
}

// Keep line feeds only as host-checked header separators. Other controls,
// including bidi overrides and terminal escapes, cannot occur on a frame line.
const debugControls = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\p{Cf}]/gu;
const singleDebugLine = (s: string) => s.replace(debugControls, ' ').replaceAll('\n', ' ');
function frameArguments(text: string): string {
  // Decoration must not close the host's call or swallow its source suffix.
  let depth = 0, quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      if (++i === text.length) return JSON.stringify(text);
    } else if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === '|') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth < 0) return JSON.stringify(text);
  }
  return quote || depth ? JSON.stringify(text) : text;
}
function renderDebugFrames(style: 'local' | 'daemon', header: string, facts: Iterable<EdDebugFrame>,
    decorate: (handle: SchemeValue) => SchemeValue, check: () => void): EdDebugRows {
  const frames = Array.from(facts), local = style === 'local';
  function* decorationFacts(): IterableIterator<EdDebugFact> {
    for (const f of frames) yield { fields: [f.paused], children: f.locals };
  }
  const args = withDebugPage(decorationFacts(), key => debugLines(decorate(key), frames.length), check);
  // A numbered restart ("  0: [abort] ...") is not a frame. Quote other
  // frame-like lines in the header so report text cannot impersonate a row.
  let text = header.replace(debugControls, ' ').replace(/^[^\S\n]*\d+:(?! \[)/gm, '> $&');
  const point = frames.length ? text.length : 0, rows = new Map<number, number>();
  for (const [i, f] of frames.entries()) {
    rows.set(text.length, f.index);
    const label = `${f.index}:`, loc = f.loc;
    const file = singleDebugLine((loc?.file || '').slice(0, 256));
    if (local && f.paused) text += `  ${label}  ${file || '<input>'}:${loc?.line ?? 1}:${loc?.col ?? 0}\n`;
    else {
      const name = singleDebugLine(f.name);
      const proc = /[\s()"|\\]/.test(name) ? JSON.stringify(name) : name;
      const decoration = args[i] && ` ${frameArguments(args[i].replace(debugControls, ' '))}`;
      const source = loc && (!local || loc.file) ? ` at ${file}:${loc.line}${!local && loc.col !== undefined ? `:${loc.col}` : ''}` : '';
      text += `  ${local ? `${label}  ` : label.padEnd(4)}(${proc}${decoration})${source}\n`;
    }
  }
  return { text, point, rows };
}

type Overlay = { start: number; end: number; lineStart: number; text: string; error: boolean };
const overlays = new WeakMap<EdBuffer, Map<number, Overlay>>();
let highlighted: { buf: EdBuffer; ver: number; range: [number, number] } | null = null;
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

/* Receipts name only the current revision of a live editor object, not its label. */
const editorSources = new WeakMap<EdBuffer, { ver: number; binding: SchemeSourceBinding }>();
let sourceSerial = 0;
function sourceOrigin(b: EdBuffer, at: number, text: string): EdSchemeLocation {
  const rope = b.rope, line = rope.lineOf(at), loc = { file: b.file || `buffer:${b.name}`, line, col: at - rope.lineStart(line) };
  // A buffer used as an evaluation context need not contain the form (e.g. minibuffer input).
  if (!Number.isSafeInteger(at) || at < 0 || text.length > rope.length - at) return loc;
  if (typeof rope.flat === 'string') { if (!rope.flat.startsWith(text, at)) return loc; }
  else for (let i = 0; i < text.length; i++) if (rope.charCodeAt(at + i) !== text.charCodeAt(i)) return loc;
  let source = editorSources.get(b);
  if (!source || source.ver !== b.ver)
    editorSources.set(b, source = { ver: b.ver, binding: { token: ++sourceSerial } });
  return { ...loc, binding: source.binding };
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
  return visitAt(b, p, pushJump);
}
function visitAt(b: EdBuffer, p: number, pushJump?: () => void) {
  pushJump?.();
  const w = Ed.windowFor(b);
  if (w) Ed.selectWindow(w); else Ed.setWindowBuffer(b);
  b.pt = p; Ed.scheduleRender();
  return true;
}
function checkedSource(loc: EdSchemeLocation | null) {
  const binding = loc?.binding;
  if (!loc || !binding || !Number.isSafeInteger(loc.line) || loc.line < 1) return null;
  const b = E.buffers.find(b => {
    const source = editorSources.get(b);
    return source?.ver === b.ver && source.binding.token === binding.token;
  });
  if (!b || !Ed.bufferLive(b) || loc.line > b.rope.lineOf(b.rope.length)) return null;
  const start = b.rope.lineStart(loc.line), col = loc.col ?? 0;
  return Number.isSafeInteger(col) && col >= 0 && start + col <= Ed.eol(b.rope, start) ? { b, p: start + col } : null;
}
async function visitDebugSource(loc: EdSchemeLocation | null, check?: () => void) {
  check?.();
  const source = checkedSource(loc);
  if (!source) return signal('user-error', 'Debugger source is unavailable or has changed');
  return visitAt(source.b, source.p, globalThis.EvilCore?.prepareJump(E.sel!, E.current, E.current.pt));
}
function highlight(loc: EdSchemeLocation | null) {
  highlighted = null;
  Ed.scheduleRender();
  const source = checkedSource(loc);
  if (!source) return;
  const { b, p } = source;
  const end = Ed.forwardSexp(b.rope, Ed.lexOf(b)!, p);
  highlighted = { buf: b, ver: b.ver, range: [p, Math.max(p + 1, end ?? p + 1)] };
  const w = Ed.windowFor(b) || Ed.popToBuffer(b, false);
  w.pt = p;
  if (E.sel === w) b.pt = p;
  Ed.scheduleRender();
}

/* Pauses and shadow-stack callers both retain the lexical scope paired with their frame. */
interface DebugDisplay { buf: EdBuffer; ver: number; serial: number; start: number; rows: Map<number, number> }
interface DebugView { error?: string; frames: SchemeFrame[]; pause?: SchemeStepPause; job?: Evaluation; display?: DebugDisplay }
function isProcedure(value: SchemeValue): value is SchemeProcedure { return typeof value === 'function'; }
let debugView: DebugView | null = null;
let debugDisplaySerial = 0;
function showError(error: string, frames: SchemeFrame[]) {
  if (debugView?.job?.pause) return signal('user-error', 'A Scheme evaluation is paused');
  if (inspection?.check) inspection = undefined;
  debugView = { error, frames };
  renderDebug(debugView);
}
function frameEnv(d: DebugView, index: number) {
  if (index === 0 && d.pause) return d.pause.environment;
  const f = d.frames[index - (d.pause ? 1 : 0)], p = f?.proc;
  const scope = f?.scope ?? (f?.frame && isProcedure(p) ? Object.getOwnPropertyDescriptor(p, 'scope')?.value as SchemeScope | null : null);
  return f?.frame && scope ? new S.Environment(scope, f.frame) : null;
}
function special(target: string | EdBuffer, mode: string, text: string, show = true) {
  const b = typeof target === 'string' ? Ed.getBufferCreate(target) : target;
  b.mode = mode; b.evilState = 'motion'; b.readOnly = true;
  b.text = text; b.pt = 0; b.markActive = false; b.modified = false;
  Ed.clearUndo(b);
  if (show) Ed.popToBuffer(b, true);
  Ed.scheduleRender();
  return b;
}
function frameCount(d: DebugView) { return d.frames.length + (d.pause ? 1 : 0); }
function debugLabel(s: string) { return singleDebugLine(s.slice(0, 512)); }
function* localFacts(d: DebugView, index: number, limit: number) {
  const env = frameEnv(d, index), locals = S.debugLocals(env?.scope ?? null, env?.frame ?? null);
  let local = locals.next();
  for (; !local.done; local = locals.next()) {
    const [name, value] = local.value;
    yield dev.debugLocal(name, value, limit);
  }
  if (local.value) yield { fields: ['…', false] };
}
function* frameFacts(d: DebugView, start: number): IterableIterator<EdDebugFrame> {
  for (let i = start, end = Math.min(frameCount(d), start + DEBUG_FRAME_PAGE); i < end; i++) {
    const paused = !!d.pause && i === 0;
    const frame = d.frames[i - (d.pause ? 1 : 0)];
    const loc = paused ? d.pause!.loc : frame.loc;
    yield { index: i, name: S.debugProcName(frame?.proc), loc, paused, locals: () => localFacts(d, i, 48) };
  }
}
// The check follows the synchronous layout call, including calls through retained buffer objects.
function duringDebugLayout<T>(run: () => T): T {
  if (H.debuggerLayoutActive) return signal('user-error', 'Nested debugger layout');
  H.debuggerLayoutActive = true;
  try { return run(); } finally { H.debuggerLayoutActive = false; }
}
function inLayout<T>(run: () => T, target = debugView?.display?.buf): T {
  if (!target) return signal('user-error', 'No debugger layout target');
  const state = new S.ThreadState('debugger layout');
  state.deadlineAt = performance.now() + 100;
  const prev = S.switchTo(state);
  try { return duringDebugLayout(run); } finally { S.switchTo(prev); }
}
function readDebugPrompt(name: string, check: () => void) {
  const label = inLayout(() => L.call('%debug-prompt', [name]));
  if (typeof label !== 'string' || !label || label !== debugLabel(label)) return signal('user-error', 'Invalid debugger prompt');
  check(); return Ed.readMini(label);
}
function debugLocalLines(d: DebugView, index: number, sep: string, eq: string, limit: number, check: () => void, target = d.display?.buf) {
  const result = inLayout(() => dev.withDebugPage(localFacts(d, index, limit), page =>
    L.call('%debug-local-lines', [page, sep, eq]), check), target);
  if (typeof result !== 'string' || result.length > 8192 || /[\r\n\u2028\u2029]/.test(result)) return signal('user-error', 'Invalid debugger locals layout');
  return result;
}
function renderDebug(d: DebugView, start = 0, guard?: () => void) {
  const current = () => debugView === d && (!d.pause || d.job?.pause === d.pause);
  const check = () => current() ? guard?.() : signal('user-error', 'The displayed debugger pause changed or is not available');
  const error = d.error === undefined ? false : debugLabel(d.error), reason = d.pause?.reason || 'step';
  const target = d.display?.buf ?? Ed.getBufferCreate('*Backtrace*');
  let text: string, layout: EdDebugRows | undefined;
  try {
    const header = inLayout(() => L.call('%debug-local-header', [error, reason]), target);
    if (typeof header !== 'string' || header.length > 2048 || !/^(?:[^\r\n\u2028\u2029]*\n){3}\n$/.test(header))
      throw new S.SchemeError('user-error', 'Invalid debugger header');
    check();
    const rendered = inLayout(() => renderDebugFrames('local', header, frameFacts(d, start),
      page => L.call('%debug-frame-lines', ['local', page]), check), target);
    const local = d.pause && start === 0 ? debugLocalLines(d, 0, '  ', '=', 48, check, target) : '';
    text = rendered.text + (!rendered.rows.size ? '\n' : '') + (local ? `\nLocals: ${singleDebugLine(local)}\n` : '');
    layout = rendered;
  } catch {
    if (!current()) return;
    if (d.display && d.display.ver === d.display.buf.ver) { guard?.(); Ed.message('Debugger layout failed'); return; }
    text = `${error === false ? `Stopped: ${reason}` : `Debugger entered: ${error}`}\n\nDebugger layout failed. c continue, q abort.\n`;
  }
  const b = special(target, 'backtrace-mode', text);
  d.display = { buf: b, ver: b.ver, serial: ++debugDisplaySerial, start, rows: layout?.rows ?? new Map() };
  b.pt = layout?.point ?? 0;
}

type Part = [string, SchemeValue];
const INSPECT_SIZE = 64, INSPECT_DEPTH = 16, INSPECT_PARTS = 1024;
const inspectDepthNotice = `Inspector depth limit reached (${INSPECT_DEPTH} levels).`;
const inspectPartsNotice = `Inspector traversal limit reached (${INSPECT_PARTS} parts).`;
const renderInspector: EdSchemeDevelopment['renderInspector'] = (style, title, depth, page, more, parts, line, check, call, explicit, partsExhausted) => {
  const invalid = () => signal('user-error', 'Invalid inspector layout');
  if (parts.length > INSPECT_SIZE) return invalid();
  const facts = parts.map(([label, v], i) => ({ fields: [i, singleDebugLine(label.slice(0, 80)), singleDebugLine(S.debugText(v, 100))] }));
  const layout = withDebugPage(facts, key => call('%inspector-layout', style, depth, page, more, key), check);
  if (!S.debugVector(layout) || layout.length !== 2) return invalid();
  const field = (v: SchemeValue[], i: number) => Object.getOwnPropertyDescriptor(v, i)?.value;
  const help = field(layout, 0), order = field(layout, 1);
  if (typeof help !== 'string' || help.length > 2048 || !S.debugVector(order) || order.length !== parts.length) return invalid();
  const local = style === 'local', rows = new Map<number, number>(), used = new Set<number>();
  let text = (local ? 'Inspector: ' : 'Inspecting ') + singleDebugLine(title.slice(0, 512)) + '\n';
  const warning = explicit && !partsExhausted && depth < INSPECT_DEPTH ? text.length : undefined;
  if (warning !== undefined) text += 'x: run user code to inspect this value.\n';
  text += help.replace(debugControls, ' ').replace(/^[^\S\n]*\d+:/gm, '> $&') + '\n';
  if (line) text += singleDebugLine(line.slice(0, 512)) + '\n';
  if (depth >= INSPECT_DEPTH) text += inspectDepthNotice + '\n';
  if (partsExhausted) text += inspectPartsNotice + '\n';
  const point = warning ?? (parts.length ? text.length : 0);
  for (let n = 0; n < order.length; n++) {
    const i = field(order, n);
    if (!Number.isInteger(i) || i < 0 || i >= parts.length || used.has(i)) return invalid();
    used.add(i); rows.set(text.length, i);
    const [, label, preview] = facts[i].fields, id = `${page * INSPECT_SIZE + i}:`;
    text += local ? `  ${id}  ${label} = ${preview}\n` : `  ${id.padEnd(4)}${String(label).padEnd(18)} ${preview}\n`;
  }
  return { text, rows, point, warning };
};
type InspectorNode = { value: SchemeValue; it?: Iterator<Part>; pending?: Part; pages: Part[][]; page: number };
function inspectNode(value: SchemeValue): InspectorNode {
  return { value, it: S.debugParts(value, S.inspectorSlot)[Symbol.iterator](), pages: [], page: 0 };
}
type Inspector = {
  buf: EdBuffer; path: InspectorNode[]; check?: () => void; remaining: number;
  display?: { ver: number; rows: Map<number, number>; warning?: number; read?: () => SchemeValue };
};
let inspection: Inspector | undefined, inspectorBuffer: EdBuffer | undefined;
const inspectorKeys = new Set<SchemeValue>(['inspector-enter', 'inspector-pop', 'inspector-next-page', 'inspector-previous-page', 'inspector-run-explicit'].map(intern));
function showInspector(view: Inspector) {
  const node = view.path.at(-1)!, b = view.buf, ver = b.ver;
  const check = () => {
    if (inspection !== view || !Ed.bufferLive(b) || b.ver !== ver) signal('user-error', 'The inspector view changed');
    view.check?.();
  };
  check();
  let parts = node.pages[node.page];
  if (!parts) {
    parts = [];
    // Charge each yielded entry, including a lookahead, even if its node is later popped.
    for (;;) {
      if (!node.pending && node.it && view.remaining) {
        const next = node.it.next();
        if (next.done) node.it = undefined;
        else { node.pending = next.value; view.remaining--; }
      }
      if (!node.pending || parts.length === INSPECT_SIZE) break;
      parts.push(node.pending); node.pending = undefined;
    }
    node.pages.push(parts);
  }
  const more = node.page + 1 < node.pages.length || !!node.pending, getter = S.inspectorGetter(node.value);
  view.display = undefined;
  const layout = inLayout(() => renderInspector('local', getter ? 'property getter' : S.debugText(node.value, 240),
    view.path.length, node.page, more, parts, '', check, (name, ...args) => L.call(name, args), !!getter, !view.remaining), b);
  check(); special(b, 'inspector-mode', layout.text, false);
  view.display = { ver: b.ver, rows: layout.rows, warning: layout.warning, read: layout.warning === undefined ? undefined : getter };
  const window = Ed.popToBuffer(b, true);
  if (inspection === view && b.ver === view.display?.ver) window.pt = b.pt = layout.point;
}
function inspect(v: SchemeValue, check?: () => void) {
  if (H.debuggerLayoutActive) return signal('user-error', 'Cannot replace the inspector from a layout');
  if (!inspectorBuffer) Ed.registerBuffer(inspectorBuffer = Ed.newFileBuffer('*Inspector*'));
  showInspector(inspection = { buf: inspectorBuffer, check, path: [inspectNode(v)], remaining: INSPECT_PARTS });
}
D('inspect', 'OBJECT', 'Inspect OBJECT without running its printer.', ([v]: SchemeValue[]) => { inspect(v); return S.UNSPEC; });
D('inspector-object', '', 'The explicitly inspected value, or #f.', () => {
  if (H.debuggerLayoutActive || !inspection?.display) return false;
  inspection.check?.(); return inspection.path.at(-1)!.value;
});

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
  if (ts.canSuspend && ts.liveEvaluation) Ed.allowKeyTurns(ts);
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
      const forms = S.readAll(req.text, req.buf ? sourceOrigin(req.buf, req.start ?? 0, req.text) : {});
      let value: SchemeValue = S.UNSPEC;
      for (const expr of forms) value = yield* S.evalInG(expr, environment);
      const pending = value as unknown as Promise<SchemeValue>;
      if (pending && typeof pending.then === 'function')
        return (yield new S.Block(Promise.resolve(pending), 'the editor operation')) as SchemeValue;
      if (!environment && !foreground) dev.recordDefinitions?.(forms, req);
      return value;
    } finally { unbindErr(); unbind(); }
  }
  running = job;
  pump(job);
  return true;
}
function finish(job: Evaluation, value: SchemeValue, failure?: { cause: unknown }) {
  Ed.finishLifecycleTask(job.ts);
  Ed.endKeyTurn(job.ts);
  running = job.parent;
  if (!running) EdSchemeDev.highlight(null);
  let result: EdSchemeResult;
  try {
    const error = failure?.cause;
    if (job.cancelled || S.Interrupt.has(error) || S.liveConditionKind(error) === 'quit') result = { quit: true };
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
  const settleTurn = Ed.keyTurnSlice(job.ts);
  const old = S.switchTo(job.ts), before = E.current, selected = E.sel, shown = selected?.buffer, mini = E.mini;
  E.current = job.current;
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
    // The evaluation keeps its current buffer between slices; the input loop sees the actual UI.
    const changedUI = E.sel !== selected || E.sel?.buffer !== shown || E.mini !== mini;
    job.current = E.current;
    E.current = changedUI ? (E.mini ? E.minibuf : E.sel?.buffer ?? before) : before;
    S.switchTo(old);
  }
  const y = r?.value;
  settleTurn(y instanceof S.Block);
  if (!r || r.done) { finish(job, r?.value as SchemeValue, failure); return; }
  if (y instanceof S.StepPause) {
    Ed.endKeyTurn(job.ts); // the debugger's commands need the keys; a question after it gets a new turn
    job.pause = y; debugView = { pause: y, frames: y.frames, job };
    EdSchemeDev.highlight(y.loc);
    renderDebug(debugView);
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
const quitWindow = L.toFn(intern('quit-window'));
function closeDebugDisplay(view: DebugView) {
  const d = view.display;
  if (d && d.serial === debugDisplaySerial && d.buf.ver === d.ver && E.current === d.buf && E.sel?.buffer === d.buf)
    L.callProc(quitWindow, []);
}
function clearDebug(view: DebugView, close: boolean) {
  if (debugView !== view) return;
  if (inspection?.check) inspection = undefined;
  debugView = null;
  EdSchemeDev.highlight(null);
  if (close) closeDebugDisplay(view);
}
function cancel(job: Evaluation, close = true) {
  if (job.cancelled) return;
  job.cancelled = true;
  Ed.cancelLifecycleTask(job.ts);
  Ed.endKeyTurn(job.ts);
  job.waiting = null;
  job.pause = null;
  const view = debugView?.job === job ? debugView : null;
  if (view) clearDebug(view, false);
  if (running?.parent === job) cancel(running);
  // Let a queued keyboard quit clear a prefix/minibuffer before its debugger popup closes.
  if (close && view) {
    const frame = E.frame, window = E.sel;
    setTimeout(() => { if (!debugView && E.frame === frame && E.sel === window) closeDebugDisplay(view); }, 0);
  }
  schedule(job);
}
function resume(view: DebugView, mode: SchemeStepMode | 'abort') {
  const { job, pause } = view;
  if (!job || !pause) {
    if (mode === 'abort') { clearDebug(view, true); return; }
    return signal('user-error', 'This saved backtrace cannot be resumed');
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
  if (H.debuggerLayoutActive) return false;
  if (!running) return EdSchemeDev.remoteInterrupt?.() ?? false;
  cancel(running);
  return true;
}
const priorBufferKilled = H.bufferKilled;
H.bufferKilled = b => {
  const view = debugView;
  priorBufferKilled?.(b);
  // An evaluation goes on in its own buffer or, unless it killed that itself, not at all. In the debugger its stack stays.
  if (running?.current === b && !running.pause && S.threadState !== running.ts) cancel(running);
  if (b === inspectorBuffer) { inspection = undefined; inspectorBuffer = undefined; }
  if (debugView !== view || view?.display?.buf !== b) return;
  if (inspection?.check) inspection = undefined;
  if (view.job) view.display = undefined;
  else clearDebug(view, false);
};

const stopActions = new Map<SchemeValue, SchemeStepMode | 'abort' | 'restart' | 'locals' | 'inspect' | 'eval' | 'visit' | 'next-page' | 'previous-page'>([
  [intern('debugger-step-into'), 'into'], [intern('debugger-step-over'), 'over'], [intern('debugger-step-out'), 'out'],
  [intern('debugger-continue-command'), 'continue'], [intern('debugger-abort-command'), 'abort'],
  [intern('debugger-restart'), 'restart'], [intern('debugger-show-locals'), 'locals'],
  [intern('debugger-inspect-local'), 'inspect'], [intern('debugger-eval-in-frame'), 'eval'],
  [intern('debugger-visit-source'), 'visit'],
  [intern('debugger-next-page'), 'next-page'], [intern('debugger-previous-page'), 'previous-page'],
]);
type DebugInput = { view: DebugView; display: DebugDisplay; frame: EdFrame | null; window: EdWindow | null };
const priorCapture = H.captureCommandInput;
H.captureCommandInput = b => {
  if (b === inspection?.buf) return inspection.display;
  const view = debugView, display = view?.display;
  return display?.buf === b && display.ver === b.ver
    ? { view, display, frame: E.frame, window: E.sel }
    : priorCapture?.(b);
};
function checkDebugDisplay(b: EdBuffer, input: DebugInput | undefined) {
  if (!input || input.view !== debugView || input.display !== input.view.display ||
      b !== input.display.buf || b.ver !== input.display.ver || !Ed.bufferLive(b) ||
      (input.view.pause && input.view.job?.pause !== input.view.pause))
    return signal('user-error', 'The displayed debugger pause changed or is not available');
  return input;
}
function checkDebugInput(b: EdBuffer, input: DebugInput | undefined) {
  const { view, frame, window } = checkDebugDisplay(b, input);
  if (E.frame !== frame || E.sel !== window || E.sel?.buffer !== b || E.current !== b)
    return signal('user-error', 'The displayed debugger pause changed or is not available');
  return view;
}
H.captureCloseGuard = b => {
  const view = debugView, display = view?.display;
  if (view && display?.buf === b && display.ver === b.ver) {
    const input = { view, display, frame: E.frame, window: E.sel };
    return () => { checkDebugDisplay(b, input); };
  }
};
H.bindDebuggerClose = (b, origin) => {
  const input = origin as DebugInput | undefined;
  if (!input?.view && debugView?.display?.buf !== b) return;
  const job = input?.view.job, pause = input?.view.pause;
  return { check: () => { checkDebugInput(b, input); }, closed: job && pause ? () => {
    if (job.pause === pause) cancel(job, false);
  } : undefined };
};
H.bindDebuggerCommand = (def, b, event) => {
  if (inspectorKeys.has(def)) {
    const view = inspection, display = view?.display, point = event?.commandPoint;
    return () => {
      if (!view || !display || display !== event?.commandOrigin || inspection !== view || view.display !== display ||
          b !== view.buf || b.ver !== display.ver || E.current !== b || event.frame !== E.frame || H.debuggerLayoutActive)
        return signal('user-error', 'The inspector view changed');
      view.check?.();
      const node = view.path.at(-1)!, action = (def as SchemeSym).name;
      if (action === 'inspector-enter' || action === 'inspector-run-explicit') {
        if (view.path.length >= INSPECT_DEPTH) return signal('user-error', inspectDepthNotice);
        if (!view.remaining) return signal('user-error', inspectPartsNotice);
      }
      if (action === 'inspector-enter') {
        const i = point === undefined ? undefined : display.rows.get(Ed.bol(b.rope, point));
        if (i === undefined) return signal('user-error', 'Point is not on an inspector part');
        view.path.push(inspectNode(node.pages[node.page][i][1]));
      } else if (action === 'inspector-run-explicit') {
        const { read, warning } = display;
        if (!event.keyboard || event.k !== 'x' || warning === undefined || point === undefined || Ed.bol(b.rope, point) !== warning)
          return signal('user-error', 'Use x at the inspector warning');
        if (!read) return signal('user-error', 'This inspector warning was already used');
        display.read = undefined;
        const value = read();
        if (inspection !== view || view.display !== display || b.ver !== display.ver) return signal('user-error', 'The inspector view changed');
        view.check?.(); view.path.push(inspectNode(value));
      } else if (action === 'inspector-pop') { if (view.path.length > 1) view.path.pop(); }
      else if (action === 'inspector-next-page' && (node.page + 1 < node.pages.length || node.pending)) node.page++;
      else if (action === 'inspector-previous-page' && node.page) node.page--;
      else return false;
      showInspector(view); return false;
    };
  }
  const action = stopActions.get(def);
  if (!action) return;
  const input = event?.commandOrigin as DebugInput | undefined;
  return async () => {
    const check = () => checkDebugInput(b, input);
    const view = check();
    switch (action) {
      case 'continue': resume(view, action); Ed.message('Continued'); return false;
      case 'abort': resume(view, action); Ed.message('Aborted'); return false;
      case 'into': case 'over': case 'out': resume(view, action); return false;
      case 'next-page': case 'previous-page': {
        const start = input!.display.start + (action === 'next-page' ? DEBUG_FRAME_PAGE : -DEBUG_FRAME_PAGE);
        if (start >= 0 && start < frameCount(view)) renderDebug(view, start, check);
        return false;
      }
      case 'restart': {
        if (!view.pause) return signal('user-error', 'This saved backtrace cannot be resumed');
        const index = await readDebugPrompt('restart', check);
        check();
        if (index.trim() === '' || Number.isNaN(Number(index))) return signal('error', 'Please enter a number.');
        if (Number(index) !== 0) return signal('user-error', 'No such restart');
        resume(view, 'abort'); Ed.message('Invoked restart abort'); return false;
      }
    }
    const index = event?.commandPoint === undefined ? undefined : input!.display.rows.get(Ed.bol(b.rope, event.commandPoint));
    if (index === undefined) return signal('user-error', 'Point is not on a stack frame');
    if (action === 'visit') {
      const loc = view.pause && index === 0 ? view.pause.loc : view.frames[index - (view.pause ? 1 : 0)]?.loc;
      return EdSchemeDev.visitDebugSource(loc ?? null, check);
    }
    if (action === 'eval') {
      const text = await readDebugPrompt('eval', check);
      check();
      const form = S.read(text), env = frameEnv(view, index) ?? S.globalEnvironment;
      return started(localEvaluate({ text: S.write(form),
        onResult: r => Ed.message(r.quit ? 'Quit' : r.error ?? r.printed ?? '') }, env, false, view.job?.ts));
    }
    if (action === 'locals') {
      Ed.message(debugLocalLines(view, index, '; ', ' = ', 96, check) || 'No locals in this frame');
      return false;
    }
    const name = (await readDebugPrompt('inspect', check)).trim();
    check();
    const env = frameEnv(view, index);
    for (const [key, value] of S.debugLocals(env?.scope ?? null, env?.frame ?? null, false)) {
      if (key === name) { inspect(value, () => { checkDebugDisplay(b, input); }); return false; }
    }
    return signal('user-error', `No local named ${name} in this frame`);
  };
};
// Scheme bodies and callbacks have no implicit authority over whichever debugger happens to be open.
for (const name of ['debugger-locals', 'debugger-eval', '%debugger-eval-local', 'debugger-step-mode',
    'debugger-continue', 'debugger-abort', 'debugger-invoke-restart', '%debugger-refresh'])
  D(name, '', 'This operation requires an explicitly selected debugger command.',
    () => signal('user-error', `${name}: use a command on the displayed backtrace`));
D('%local-thread-status', '', 'Local evaluator state, worker counts and busy slot numbers; no jobs or thread objects.', () => {
  const { alive, size, busy, queued } = globalThis.EdPool.stats();
  return [running?.pause ? 'paused' : running ? 'active' : 'idle', Number(alive), Number(size), Number(queued),
    Array.isArray(busy) ? busy : []];
});
D('room-internal', '', 'Buffer count and text size in this frame.', () => S.listOf([
  S.cons(intern('buffers'), E.buffers.length),
  S.cons(intern('chars'), E.buffers.reduce((n, b) => n + b.rope.length, 0)),
]));

/* Is TEXT about the buffer shown here: a variable it has a value of its own for, or a call of a procedure with the
   property in-frame? edwind knows neither the buffer's variables nor what is asked from it. */
function aboutThisBuffer(text: string) {
  const own = (form: SchemeValue): boolean => form instanceof S.Sym ? !!E.current.locals?.has(form.name)
    : form instanceof L.Pair && form.car instanceof S.Sym
      && (form.car === intern('begin') ? L.arr(form.cdr).every(own) : L.truthy(L.call('get', [form.car, intern('in-frame')])));
  try { const forms = L.readAll(text); return forms.length > 0 && forms.every(own); } catch { return false; }
}

/* Commands return to the input loop as soon as the first slice runs. No command awaits a
   runaway computation, so the ordinary keyboard queue can still deliver C-g. */
const dev: EdSchemeDevelopment = {
  renderInspector,
  aproposLimit: 8192,
  aproposText,
  duringDebugLayout, withDebugPage, debugLines, debugLocal, renderDebugFrames,
  evaluate(req) {
    if (!dev.remoteEvaluate || !req.retainResult && aboutThisBuffer(req.text)) return localEvaluate(req);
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
  interrupt, highlight, visitDefinition, visitDebugSource, sourceOrigin,
  stopCommand: def => stopActions.has(def) || inspectorKeys.has(def) ? (def as SchemeSym).name : undefined,
};
globalThis.EdSchemeDev = dev;
H.interruptEvaluation = () => { interrupt(); };
CMD('scheme-debug-last-error', '', '', 'Open the debugger on the most recent failed evaluation.', () => {
  if (!lastError) return signal('user-error', 'No Scheme evaluation error');
  lastError(); return false;
});

/* Source spans carry checked native offsets; Scheme decides what to do with
   them and receives only the detached result status and text. */
class SourceSpan implements SchemeForeign {
  readonly buf: EdBuffer;
  readonly start: number;
  readonly end: number;
  readonly ver: number;
  constructor(buf: EdBuffer, start: number, end: number) {
    this.buf = buf; this.start = start; this.end = end; this.ver = buf.ver;
  }
  __print() { return '#<scheme-source-span>'; }
  current() { return Ed.bufferLive(this.buf) && this.buf.ver === this.ver; }
  request() {
    if (!this.current()) return signal('user-error', 'Scheme source has changed');
    return { buf: this.buf, start: this.start, text: this.buf.rope.slice(this.start, this.end) };
  }
}
function sourceSpan(value: SchemeValue) {
  if (!(value instanceof SourceSpan)) return signal('wrong-type-argument', 'expected a Scheme source span');
  return value;
}
function sourceOffset(buf: EdBuffer, pos: SchemeValue) {
  const at = S.int(pos) - 1;
  if (at < 0 || at > buf.rope.length) return signal('args-out-of-range', pos);
  return at;
}
function lastSexp(b: EdBuffer) {
  const end = H.sexpEnd?.(b) ?? b.pt;
  const start = Ed.backwardSexp(b.rope, Ed.lexOf(b)!, end);
  if (start === null || start === end) return signal('scan-error', 'No expression before point');
  return new SourceSpan(b, start, end);
}
function topLevel(b: EdBuffer, point: number) {
  const r = S.reader(b.text);
  let start = 0, end = 0;
  while (!r.done) {
    start = r.pos;
    r.form();
    end = r.pos;
    if (point <= end) return new SourceSpan(b, start, end);
  }
  if (end > start && /^\s*$/.test(b.rope.slice(end, point))) return new SourceSpan(b, start, end);
  return signal('scan-error', 'No top-level form at or after point');
}
D('%scheme-source-span-at', 'KIND POSITION', 'Capture a top-level or line span at POSITION, or the last sexp before point.', ([kind, position]: SchemeValue[]) => {
  const b = E.current;
  if (kind === intern('last-sexp')) return lastSexp(b);
  const point = sourceOffset(b, position);
  if (kind === intern('top-level')) return topLevel(b, point);
  if (kind === intern('line')) return new SourceSpan(b, Ed.bol(b.rope, point), Ed.eol(b.rope, point));
  return signal('wrong-type-argument', 'expected top-level, last-sexp or line');
});
D('%scheme-source-span', 'BUFFER START END', 'Capture a source span by its ordered, 1-based positions.', ([buffer, start, end]: SchemeValue[]) => {
  const b = Ed.toBuffer(buffer), from = sourceOffset(b, start), to = sourceOffset(b, end);
  if (from > to) return signal('args-out-of-range', start, end);
  return new SourceSpan(b, from, to);
});
D('%scheme-source-tail-position', 'SPAN', 'Position of the last non-whitespace character in SPAN (its start if blank), or #f if stale.', ([span]: SchemeValue[]) => {
  const src = sourceSpan(span);
  if (!src.current()) return false;
  let tail = src.end;
  while (tail > src.start && /\s/.test(src.buf.rope.charAt(tail - 1))) --tail;
  return Math.max(src.start, tail - 1) + 1;
});
D('%scheme-source-annotate!', 'SPAN POSITION LABEL ERROR?', 'Display a single-line LABEL for an unchanged source span.', ([span, pos, label, error]: SchemeValue[]) => {
  const src = sourceSpan(span);
  if (!src.current()) return false;
  const { buf: b, start, end } = src, anchor = sourceOffset(b, pos), text = S.str(label);
  if (anchor < start || anchor > end) return signal('args-out-of-range', pos);
  if (/[\x00-\x1f\x7f]/.test(text)) return signal('user-error', 'Scheme annotation must be a single display line');
  let rows = overlays.get(b);
  if (!rows) overlays.set(b, rows = new Map());
  rows.set(Ed.eol(b.rope, anchor), { start, end, lineStart: Ed.bol(b.rope, anchor), text, error: L.truthy(error) });
  Ed.scheduleRender();
  return false;
});
D('%scheme-source-insert!', 'SPAN TEXT', 'Insert TEXT after an unchanged source span using the normal editor edit checks.', ([span, text]: SchemeValue[]) => {
  const src = sourceSpan(span);
  if (!src.current()) return false;
  const { buf: b, end } = src, value = S.str(text), save = E.current;
  E.current = b;
  try { Ed.runCallback(() => { b.pt = end; Ed.insertText(b, value); }); }
  finally { E.current = save; }
  return false;
});
D('%scheme-source-read-error!', 'CONDITION', 'Record a source reader failure for the native debugger and return its report.', ([error]: SchemeValue[]) => {
  const report = S.liveErrorMessage(error);
  lastError = () => showError(report, []);
  return report;
});

function presentResult(present: SchemeProcedure, r: EdSchemeResult, src?: SourceSpan) {
  const kind = intern(r.quit ? 'quit' : r.error !== undefined ? 'error' : 'value');
  const text = r.quit ? '' : r.error ?? r.printed ?? S.writePreview(r.value);
  try { S.callProc(present, src ? [kind, text, src.buf.name] : [kind, text]); }
  catch (error) { Ed.reportError(error); }
}
function started(ok: boolean) {
  if (!ok) signal('user-error', 'A Scheme evaluation is already running');
  return false;
}
D('%scheme-source-evaluate!', 'SPAN WRITABLE? STEP? PRESENT', 'Schedule a source span and deliver (STATUS TEXT BUFFER-NAME) to PRESENT.', ([span, writable, step, callback]: SchemeValue[]) => {
  const src = sourceSpan(span), present = L.toFn(callback);
  if (L.truthy(writable)) Ed.checkRO(src.buf);
  return started(dev.evaluate({ ...src.request(), step: L.truthy(step), onResult: r => presentResult(present, r, src) }));
});
CMD('scheme-step-form', '', '', 'Evaluate the top-level form at point, stopping before its first expression.', () =>
  L.call('scheme-source--at', [intern('top-level'), E.current.pt + 1, false, true]));
D('%scheme-source-send!', 'SPAN', 'Send a checked source span through the private Scheme REPL receiver.', ([span]: SchemeValue[]) => {
  const req = sourceSpan(span).request();
  if (!dev.send) return signal('user-error', 'Scheme REPL is not loaded');
  dev.send(req);
  return false;
});
D('%scheme-evaluate-text!', 'TEXT LOCAL? PRESENT', 'Schedule expression text and deliver (STATUS TEXT) to PRESENT.', ([text, local, callback]: SchemeValue[]) => {
  const present = L.toFn(callback), req: EdSchemeRequest = { text: S.str(text), onResult: r => presentResult(present, r) };
  return started(L.truthy(local) ? localEvaluate(req) : dev.evaluate(req));
});
D('%scheme-evaluate-frame-text', 'TEXT PRESENT', 'Run foreground Ex text locally and deliver (STATUS TEXT) to PRESENT before returning.', ([text, callback]: SchemeValue[]) => {
  const present = L.toFn(callback), { promise, resolve } = Promise.withResolvers<void>();
  started(localEvaluate({ text: S.str(text), onResult(r) {
    try { presentResult(present, r); } finally { resolve(); }
  } }, undefined, true));
  return promise;
});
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
]) CMD(command, 'aProcedure: ', 'PROCEDURE', doc, ([name]: SchemeValue[]) => started(dev.evaluate({
  text: `(${fn} ${S.write(S.list(intern('quote'), name))})`,
  onResult: r => Ed.message(r.quit ? 'Quit' : r.error ?? r.printed ?? S.writePreview(r.value)),
})));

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
D('%visit-definition', 'FILE LINE [COL AFTER]', 'Visit a definition in the frame; then call AFTER, if given, with whether it was found, and answer its value.', ([file, line, col, after]: SchemeValue[]) =>
  visitDefinition({ file: S.str(file), line: S.int(line), col: col === undefined || col === false ? 0 : S.int(col) }).then(ok => {
    if (!ok) Ed.message(`Definition: ${file}:${line}`);
    return isProcedure(after) ? L.apply(after, [ok]) : ok;
  }));
D('%show-special', 'NAME TEXT [SELECT]', 'Display a read-only buffer with TEXT; with SELECT #f, without selecting it.', ([name, text, select]: SchemeValue[]) => {
  if (select !== false) return special(S.str(name), 'special-mode', S.str(text));
  const b = special(S.str(name), 'special-mode', S.str(text), false);
  Ed.popToBuffer(b, false);
  return b;
});
// Install the pure formatter at boot, not by looking up mutable procedures while rendering.
let aproposLayout: SchemeProcedure | undefined;
D('%install-apropos-layout', 'RENDER', 'Install the shipped apropos formatter at startup.', ([render]: SchemeValue[]) => {
  if (!aproposLayout && isProcedure(render)) aproposLayout = render;
  return S.UNSPEC;
});
function aproposText(pattern: string, rows: Iterable<string[]>, count?: number): string {
  if (!aproposLayout) return signal('user-error', 'Apropos layout was not loaded');
  const render = aproposLayout, chunks: string[] = [];
  const field = (s: string) => singleDebugLine(s.slice(0, 256));
  const emit = (title: string | false, page: string[][], more = false) => {
    const text = S.callProc(render, [count ?? false, title, page, more]);
    if (typeof text !== 'string' || text.length > 32768) return signal('user-error', 'Invalid apropos layout');
    chunks.push(text);
  };
  emit(count === undefined ? field(pattern) : singleDebugLine(JSON.stringify(pattern.slice(0, 256))), []);
  let page: string[][] = [], seen = 0;
  for (const row of rows) {
    if (seen++ === dev.aproposLimit) { emit(false, page, true); return chunks.join(''); }
    page.push(row.map(field));
    if (page.length === DEBUG_FRAME_PAGE) { emit(false, page); page = []; }
  }
  const truncated = count !== undefined && count > seen;
  if (page.length || truncated) emit(false, page, truncated);
  return chunks.join('');
}
D('%apropos-text', 'PATTERN', 'List names and documentation matching PATTERN.', ([pat]: SchemeValue[]) => {
  if (typeof pat !== 'string') throw new S.SchemeError('wrong-type-argument', 'apropos: expected a string');
  let re: RegExp;
  try { re = new RegExp(pat, 'i'); } catch (e) { return signal('user-error', (e as Error).message); }
  function* rows() {
    for (const name of [...new Set([...S.globals.keys(), ...S.macros.keys()])].sort()) {
      if (!re.test(name)) continue;
      const slot = S.aproposBindingSlot(S.globals.get(name)), f: SchemeValue = slot?.value;
      const macro = S.macros.has(name), proc = isProcedure(f);
      if (!macro && (!slot || ('value' in slot && f === undefined))) continue;
      const kind = macro ? 'macro' : proc ? S.aproposProcField(f, 'interactive') === undefined ? 'function' : 'command' : 'variable';
      const doc = proc ? S.aproposProcField(f, 'doc') : S.gdoc.get(name);
      yield [name, kind, '', typeof doc === 'string' ? doc.slice(0, 256).split('\n', 1)[0] : ''];
    }
  }
  return aproposText(pat, rows());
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
interface Documentation { args?: string; doc?: string; file?: string | null; line?: number | null; col?: number | null }
async function remoteDoc(name: string) {
  if (!dev.remoteEvaluate) return null;
  const r = await Ed.sync.call({ cmd: 'scheme-documentation', args: [name] });
  if (r.error) return null;
  return (r.value ?? null) as Documentation | null;
}
/* Help at point is Scheme's (scm/debug.scm): what it needs of a procedure here and of the attached server. */
D('%scheme-procedure-help', 'NAME', 'The #(SIGNATURE DOCUMENTATION) of the procedure NAME names here, or #f.', ([x]: SchemeValue[]) => {
  const name = x instanceof S.Sym ? x.name : S.str(x), f = L.get(name);
  return isProcedure(f) ? [signature(name, f), f.doc || false] : false;
});
const remoteDocumentation = D<SchemeProcedure>('%scheme-remote-documentation', 'NAME', 'The attached server’s #(ARGUMENTS DOCUMENTATION FILE LINE COLUMN) for NAME, or #f; #f at once when not attached.', () =>
  dev.remoteEvaluate ? signal('cannot-block', '%scheme-remote-documentation: this caller cannot wait') : false);
remoteDocumentation.gen = function* ([x]: SchemeValue[]): SchemeGen {
  if (!dev.remoteEvaluate) return false;
  if (!S.canSuspendHere()) return signal('cannot-block', '%scheme-remote-documentation: this caller cannot wait');
  const d = (yield new S.Block(remoteDoc(x instanceof S.Sym ? x.name : S.str(x)), 'Scheme documentation')) as Documentation | null;
  // What JavaScript took as missing is #f: an empty text, a line below 1; column 0 stays.
  const text = (v: unknown) => typeof v === 'string' && v ? v : false;
  const at = (v: unknown, least: number) => Number.isSafeInteger(v) && (v as number) >= least ? v as number : false;
  return d ? [typeof d.args === 'string' ? d.args : false, text(d.doc), text(d.file), at(d.line, 1), at(d.col, 0)] : false;
};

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
