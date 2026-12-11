/// <reference path="./widgets.d.ts" />
/// <reference path="./babel-core.d.ts" />

declare var EdWidgets: {
  active(b: EdBuffer): boolean;
  at(b: EdBuffer, line: number): readonly EdWidgetView[] | undefined;
  selected(f: EdFrame, widget: EdWidgetView): boolean;
  use(f: EdFrame, w: EdWindow, widget: EdWidgetView, action: EdWidgetAction): void;
  key(f: EdFrame, key: string): boolean | Promise<boolean>;
  html(f: EdFrame, b: EdBuffer, widget: EdWidgetView): string;
  wire(f: EdFrame, root: HTMLElement): void;
};

// The frame and the embed resolve a DOM hit to different buffer views, but use the
// same controls and pointer gestures. The embed has no editor frame or command loop.
const EdWidgetControls = (() => {
  const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const css = (scope: string) => `
${scope} .ed-widget {
  font: inherit; color: inherit; display: inline-block; vertical-align: middle; touch-action: manipulation;
  min-width: 44px; min-height: 44px; max-width: 100%; margin-inline: 3px; padding: 0 8px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  border: 1px solid var(--ed-rule, var(--dot, #9f9387)); border-radius: 6px;
  background-color: var(--ed-menu-bg, var(--panel-2, #efe9dd)); cursor: pointer;
}
${scope} .ed-widget-selected,
${scope} .ed-widget:focus-visible { outline: 2px solid var(--accent, #005e8b); outline-offset: -3px; }
${scope} .ed-widget-slider {
  width: 8em; touch-action: none; cursor: ew-resize;
  background-image: linear-gradient(to right, var(--ed-region, #a0cef0) 0 var(--ed-widget-value), transparent var(--ed-widget-value));
}
${scope} .ed-widget-toggle[aria-pressed="true"] { background-color: var(--ed-paren, #7fdfcf); }
`;
  function html(widget: EdWidgetView, literal: string, attrs: string, selected = false) {
    const { kind } = widget, label = escape(widget.text);
    const classes = `ed-widget ed-widget-${kind}${selected ? ' ed-widget-selected' : ''}`;
    const ratio = Math.round((widget.ratio ?? 0) * 100);
    const state = kind === 'slider' ? ` role="slider" aria-label="Slider" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${ratio}" aria-valuetext="${label}" style="--ed-widget-value:${ratio}%"`
      : kind === 'toggle' ? ` aria-pressed="${/^(?:true|#t|#true)$/i.test(literal)}"` : '';
    return `<button type="button" class="${classes}"${attrs}${state}>${label}</button>`;
  }
  type Hit = { widget: EdWidgetView; el: HTMLButtonElement };
  type Listen = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => void;
  function wire<T extends Hit>(root: HTMLElement, on: Listen, hit: (e: Event) => T | undefined,
      use: (target: T, action: EdWidgetAction) => void) {
    let drag: (T & { pointer: number; value: number; left: number; width: number }) | null = null;
    const move = (e: PointerEvent) => {
      if (!drag || drag.pointer !== e.pointerId) return;
      drag.value = Math.max(0, Math.min(1, (e.clientX - drag.left) / drag.width));
      drag.el.style.setProperty('--ed-widget-value', `${drag.value * 100}%`);
    };
    on('pointerdown', e => {
      if (drag && !drag.el.isConnected) drag = null;
      if (e.button !== 0 || !e.isPrimary || drag) return;
      const target = hit(e);
      if (target?.widget.kind !== 'slider') return;
      e.preventDefault();
      const rect = target.el.getBoundingClientRect();
      // Capture on the stable root, not on a button redisplay can replace.
      root.setPointerCapture(e.pointerId);
      drag = { ...target, pointer: e.pointerId, value: 0, left: rect.left, width: Math.max(1, rect.width) };
      move(e);
    });
    on('pointermove', move);
    const finish = (e: PointerEvent, cancelled: boolean) => {
      if (!drag || drag.pointer !== e.pointerId) return;
      if (!cancelled) move(e);
      const target = drag;
      drag = null;
      target.el.style.setProperty('--ed-widget-value', `${Math.round((target.widget.ratio ?? 0) * 100)}%`);
      if (!cancelled) use(target, target.value);
    };
    on('pointerup', e => finish(e, false));
    on('pointercancel', e => finish(e, true));
    on('lostpointercapture', e => finish(e, true));
    on('click', e => {
      const target = hit(e);
      if (target && target.widget.kind !== 'slider') use(target, 'activate');
    });
  }
  return { html, css, wire, escape };
})();

const EdWidgetLiveDelay = 250;
const edWidgetLive = (b: BabelSourceBlock) => b.attrs.live === true || b.attrs.live === 'yes' || b.attrs.live === 'true';
const edWidgetRunnable = (b: BabelSourceBlock) => b.kind === 'src' && b.attrs.eval !== 'no' && b.attrs.eval !== 'never';

if (globalThis.Ed) (function () {
'use strict';
const { Ed, L } = globalThis, { E } = Ed;
const EXECUTE = '%babel-execute-widget-block';
type FrameExecutor = { run: SchemeProcedure | SchemeParam; stop: SchemeProcedure | SchemeParam };
const frameExecutors = new Map<string, FrameExecutor>();
let frameRegistry = 0;
type Widget = EdWidgetView & { block?: BabelSourceBlock; stop?: FrameExecutor['stop']; id: number };
type Index = { ver: number; registry: number; frameRegistry: number; mode: string; executors: SchemeValue; rows: Map<number, Widget[]> };
const index = new WeakMap<EdBuffer, Index>();
let nextId = 0;
const emptyRows = new Map<number, Widget[]>();

function frameAccessible(b: EdBuffer, block: BabelSourceBlock) {
  const q = b.restriction;
  return !q || (block.begin >= q.s && block.end <= q.e);
}

function runFrame(parsed: BabelParsed, block: BabelSourceBlock, executor: FrameExecutor, live: boolean) {
  let code: string;
  try { code = EdBabelCore.executionCode(parsed, block); }
  catch (e) { return L.signal('user-error', L.errorMessage(e)); }
  // An executor may load a library before playing. Keep the command loop available to Stop.
  const result = L.callProc(executor.run, [code, live, block.begin + 1]) as SchemeValue | Promise<SchemeValue>;
  if (result instanceof Promise) void result.catch(Ed.reportError);
  return true;
}

if (Ed.host.kind === 'browser') {
  L.D('%babel-register-frame-executor', 'lang run stop', 'Register a local browser executor for a fence language.',
    ([lang, run, stop]: SchemeValue[]) => {
      const key = L.S.str(lang, 'babel-define-frame-executor');
      frameExecutors.set(key, { run: L.S.proc(run), stop: L.S.proc(stop) });
      frameRegistry++;
      for (const f of E.frames) f._rkey = null;
      Ed.scheduleRender();
      return key;
    });
  L.D('%babel-execute-frame-block-at-point', '', 'Run the registered frame executor at point, or return #f to use normal Babel.',
    () => {
      const b = E.current;
      if (!frameExecutors.size || !Ed.modeChain(b.mode).includes('markdown-mode')) return false;
      const parsed = EdBabelCore.parse(b.text);
      const point = b.pt;
      const block = parsed.blocks.find(({ begin, end, result }) => (begin <= point && point < end) ||
        (result && result.begin <= point && point < result.end));
      const executor = block && frameExecutors.get(block.lang);
      if (!block || !executor) return false;
      const reason = block.kind !== 'src' ? 'is data: nothing runs it'
        : !block.closed ? 'is not closed'
        : !edWidgetRunnable(block) ? 'says eval=no'
        : !frameAccessible(b, block) ? 'is outside the accessible buffer' : null;
      if (reason) return L.signal('user-error', `${block.id ?? `the block at line ${block.line}`} ${reason}`);
      cancelRuns(scheduled.get(b), block.begin);
      return runFrame(parsed, block, executor, false);
    });
}

function scan(b: EdBuffer): Map<number, Widget[]> {
  const mode = b.mode;
  if (mode !== 'markdown-mode' && mode !== 'scheme-mode' && mode !== 'scheme-interaction-mode' && !Ed.modeParents.has(mode)) return emptyRows;
  const registry = EdWidgetParser.version;
  const executors = L.get('babel-executors'), old = index.get(b);
  if (old && old.ver === b.ver && old.mode === mode && old.registry === registry &&
      old.executors === executors && old.frameRegistry === frameRegistry) return old.rows;
  const modes = Ed.modeChain(mode), markdown = modes.includes('markdown-mode');
  const scheme = modes.includes('scheme-mode') || modes.includes('scheme-interaction-mode');
  const rows = markdown || scheme ? new Map<number, Widget[]>() : emptyRows;
  index.set(b, { ver: b.ver, registry, frameRegistry, mode, executors, rows });
  if (rows === emptyRows) return rows;
  const addWidget = (widget: Widget) => {
    const line = Ed.bol(b.rope, widget.end - 1), row = rows.get(line);
    if (row) row.push(widget); else rows.set(line, [widget]);
  };
  const add = (text: string, offset: number, syntax: 'scheme' | 'call', block?: BabelSourceBlock) => {
    for (const view of EdWidgetParser.scan(text, syntax)) {
      addWidget({ ...view, start: offset + view.start, end: offset + view.end,
        from: offset + view.from, to: offset + view.to, block, id: ++nextId });
    }
  };
  if (markdown) {
    const langs = new Set<string>();
    for (let p = executors; p instanceof L.Pair; p = p.cdr) if (p.car instanceof L.Pair && typeof p.car.car === 'string') langs.add(p.car.car);
    for (const block of EdBabelCore.parse(b.text).blocks) {
      if (!edWidgetRunnable(block)) continue;
      const local = frameExecutors.get(block.lang);
      if (local && block.closed) {
        const end = Ed.eol(b.rope, block.begin);
        addWidget({ kind: 'button', text: 'Run', name: 'babel-frame-run', block,
          start: block.begin, end, from: end, to: end, id: ++nextId, update: noWidgetEdit });
        addWidget({ kind: 'button', text: 'Stop', name: 'babel-frame-stop', block, stop: local.stop,
          start: block.begin, end, from: end, to: end, id: ++nextId, update: noWidgetEdit });
      }
      if (local ? block.closed : langs.has(block.lang))
        add(b.rope.slice(block.bodyStart, block.bodyEnd), block.bodyStart, block.lang === 'scheme' ? 'scheme' : 'call', block);
    }
  } else add(b.text, 0, 'scheme');
  for (const row of rows.values()) row.sort((a, z) => a.end - z.end || a.start - z.start);
  return rows;
}
const noWidgetEdit = () => null;

function shown(b: EdBuffer, widget: Widget) {
  const q = b.restriction;
  if (q && (widget.start < q.s || widget.end > q.e)) return false;
  if (widget.block && frameExecutors.has(widget.block.lang) && !frameAccessible(b, widget.block)) return false;
  const folds = Ed.foldsOf(b);
  if (!folds) return true;
  // Even if the final row is shown, never expose a literal in a folded part of a multiline call.
  const first = Ed.bol(b.rope, widget.start), last = Ed.bol(b.rope, widget.end - 1);
  return !Ed.foldAt(folds, first) && !Ed.foldAt(folds, last) && !folds.some(r => r.s >= first && r.s < last);
}
function at(b: EdBuffer, line: number) {
  if (b.fileFormat?.binary || b.minibuf) return;
  const row = scan(b).get(line);
  return row && (b.restriction || Ed.foldsOf(b) ? row.filter(widget => shown(b, widget)) : row);
}
function current(b: EdBuffer, widget: EdWidgetView): Widget | undefined {
  return at(b, Ed.bol(b.rope, widget.end - 1))?.find(w => w === widget);
}

type Focus = { window: EdWindow; widget: Widget };
const focuses = new WeakMap<EdFrame, Focus>();
function focus(f: EdFrame, w: EdWindow, widget?: Widget) {
  if (widget) focuses.set(f, { window: w, widget }); else focuses.delete(f);
  f._rkey = null;
  Ed.scheduleRender();
}
function selected(f: EdFrame, widget: EdWidgetView) {
  const hit = focuses.get(f);
  return f.sel === hit?.window && !f.mini && hit?.widget === widget;
}

function command(name: string, fn: () => SchemeValue | Promise<SchemeValue>): SchemeProcedure {
  return Object.assign(fn, { procName: name, interactive: '', props: new Map([[L.intern('multiple-cursors'), L.intern('once')],
    [L.intern('evil-repeat'), L.intern('abort')]]) }) as SchemeProcedure;
}
function targets(f: EdFrame, w: EdWindow, b: EdBuffer) {
  return E.frames.includes(f) && !f.mini && !w.previewOnly && w.buffer === b && Ed.leaves(f.wroot).includes(w);
}
function take(f: EdFrame, w: EdWindow) {
  if (E.frame !== f) Ed.selectFrame(f);
  if (E.sel !== w) Ed.selectWindow(w);
  return !E.mini && E.frame === f && E.sel === w;
}

type Run = { marker: EdMarker; expected: string; timer?: ReturnType<typeof setTimeout> };
const scheduled = new WeakMap<EdBuffer, Set<Run>>();
function cancelRuns(pending: Set<Run> | undefined, start: number) {
  if (!pending) return;
  for (const entry of pending) if (entry.marker.pos === start) {
    clearTimeout(entry.timer);
    entry.marker.release();
    pending.delete(entry);
  }
}

function queueRun(f: EdFrame, w: EdWindow, b: EdBuffer, block: BabelSourceBlock, live: boolean) {
  const executor = frameExecutors.get(block.lang);
  if (!executor && !Ed.hooks.serverCommand && !L.get('%babel-localize')) {
    Ed.message('Running this block requires standalone desktop Edwin or an edwind connection');
    Ed.scheduleRender();
    return;
  }
  let pending = scheduled.get(b);
  if (!pending) scheduled.set(b, pending = new Set());
  cancelRuns(pending, block.begin);
  const run: Run = { marker: new Ed.Marker(null, null, 'after').set(b, block.begin), expected: b.rope.slice(block.begin, block.end) };
  pending.add(run);
  const begin = () => {
    const p = run.marker.pos;
    return p !== null && !run.marker.dead && targets(f, w, b) && f === E.frame && w === f.sel &&
      b.rope.slice(p, p + run.expected.length) === run.expected ? p : null;
  };
  const retire = () => { pending.delete(run); run.marker.release(); };
  const send = () => Ed.deferCommand(async () => {
    if (begin() === null) { retire(); return; }
    if (!executor && b.shared && Ed.hooks.serverCommand) {
      // A previously queued replica edit may not be on the wire yet. Do not hold the input loop while it drains.
      void (async () => {
        try {
          const sent = await Ed.sync.waitForQueuedEdits(b);
          const p = begin();
          if (p === null) return;
          if (!sent || sent === 'timeout') { Ed.message('Widget run cancelled: edwind did not receive the edits'); return; }
          const reply = await Ed.sync.call({ cmd: EXECUTE, args: [p + 1, run.expected], buf: String(b.id), ctx: { point: p + 1 } });
          if (!E.frames.includes(f)) return;
          Ed.withFrame(f, () => {
            if (reply.error) Ed.message(reply.error.condition === 'quit' ? 'Quit' : reply.error.report);
            else if (typeof reply.msg === 'string') Ed.message(reply.msg);
          });
        } catch (e) { Ed.reportError(e); }
        finally { retire(); Ed.scheduleRender(); }
      })();
    } else {
      try {
        await Ed.runCommand(command(executor ? 'inline-babel-frame-run' : EXECUTE, () => {
          const p = begin();
          if (p === null) return false;
          if (executor) {
            const parsed = EdBabelCore.parse(b.text);
            const now = parsed.blocks.find(x => x.begin === p && x.end === p + run.expected.length);
            return now?.closed && edWidgetRunnable(now) && frameAccessible(b, now)
              ? runFrame(parsed, now, executor, live) : false;
          }
          if (!L.get('%babel-localize')) return L.signal('user-error', 'The block must be in a shared note to run in edwind');
          return L.call(EXECUTE, [p + 1, run.expected]);
        }));
      } finally { retire(); Ed.scheduleRender(); }
    }
  });
  if (live) run.timer = setTimeout(send, EdWidgetLiveDelay);
  else send();
}

async function apply(f: EdFrame, w: EdWindow, view: EdWidgetView, action: EdWidgetAction) {
  const b = w.buffer;
  if (!targets(f, w, b)) return;
  const widget = current(b, view);
  if (!widget || !take(f, w)) return;
  focus(f, w, widget);
  if (widget.kind === 'button') {
    if (action === 'activate') {
      if (widget.block && widget.stop) {
        const { block, stop } = widget;
        await Ed.runCommand(command('inline-babel-frame-stop', () => {
          cancelRuns(scheduled.get(b), block.begin);
          return L.callProc(stop, []);
        }));
      } else if (widget.block) queueRun(f, w, b, widget.block, false);
      else await Ed.runCommand(command('inline-widget-evaluate', () => E.current === b && current(b, view)
        ? L.call('%eval-widget-form', [widget.start + 1]) : false));
    }
    return;
  }
  await Ed.runCommand(command('inline-widget-edit', () => {
    if (E.current !== b || !current(b, view)) return false;
    const text = widget.update(action);
    if (text === null || text === b.rope.slice(widget.from, widget.to)) return false;
    Ed.checkRO(b);
    // Use one replacement op for the ordinary edit log, buffer markers and replica undo grouping.
    Ed.editText(b, widget.from, widget.to - widget.from, text);
    b.modified = true;
    const end = widget.end + text.length - (widget.to - widget.from);
    const next = at(b, Ed.bol(b.rope, end - 1))?.find(x => x.start === widget.start && x.name === widget.name);
    focus(f, w, next);
    if (next?.block && edWidgetLive(next.block)) queueRun(f, w, b, next.block, true);
    return true;
  }));
  Ed.scheduleRender();
}
function use(f: EdFrame, w: EdWindow, view: EdWidgetView, action: EdWidgetAction) {
  const b = w.buffer;
  Ed.deferCommand(async () => { if (w.buffer === b) await apply(f, w, view, action); });
}
function key(f: EdFrame, k: string) {
  const w = f.sel, old = focuses.get(f);
  const cycle = k === '<f6>' || k === 'S-<f6>';
  if (!old && !cycle) return false;
  if (!w || f.mini || w.previewOnly || globalThis.EdSideDiff?.active(w) || E.isearch || E.prompt) return false;
  const b = w.buffer;
  const first = Ed.lineNoB(b, w.start), last = w.lastLine || first;
  const visible = (widget: Widget) => {
    const line = Ed.lineNoB(b, widget.end - 1);
    return line >= first && line <= last;
  };
  const active = old?.window === w && current(b, old.widget) && visible(old.widget) ? old.widget : undefined;
  if (cycle) {
    const row = [] as Widget[];
    for (let n = first; n <= last; n++) {
      const widgets = at(b, Ed.lineStartB(b, n));
      if (widgets) row.push(...widgets);
    }
    if (!row.length) { if (old) focus(f, w); return false; }
    const step = k === '<f6>' ? 1 : -1, i = active ? row.indexOf(active) : step > 0 ? -1 : 0;
    focus(f, w, row[(i + step + row.length) % row.length]);
    return true;
  }
  if (!active) { if (old) focus(f, w); return false; }
  const action = k === '<left>' || k === '<down>' ? 'prev'
    : k === '<right>' || k === '<up>' ? 'next' : k === 'RET' || k === 'SPC' ? 'activate' : null;
  if (action) return apply(f, w, active, action).then(() => true);
  focus(f, w);
  return k === 'ESC';
}

if (Ed.host.kind === 'browser') Ed.host.page.addStyle('edwin-inline-decorations', `
${EdWidgetControls.css(':where(.edwin-frame, #frame)')}
:where(.edwin-frame, #frame) [data-ed-drawing] svg { display: block; width: 100%; height: 100%; }
`);
function html(f: EdFrame, b: EdBuffer, view: EdWidgetView) {
  const widget = view as Widget;
  const literal = widget.kind === 'toggle' ? b.rope.slice(widget.from, widget.to) : '';
  const o = widget.end - Ed.bol(b.rope, widget.end - 1);
  return EdWidgetControls.html(widget, literal, ` tabindex="-1" data-o="${o}" data-len="0" data-ed-widget="${widget.id}"`, selected(f, widget));
}
type ViewHit = { el: HTMLButtonElement; w: EdWindow; widget: Widget };
function wire(f: EdFrame, root: HTMLElement) {
  const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
    root.addEventListener(type, fn as EventListener);
    f.listeners.push([root, type, fn]);
  };
  const hit = (e: Event): ViewHit | undefined => {
    const el = (e.target as Element | null)?.closest?.<HTMLButtonElement>('.ed-widget');
    const line = el?.closest<HTMLElement>('.ln');
    if (!el || !line || f.mini) return;
    const w = Ed.leaves(f.wroot).find(w => w.view === line.parentElement);
    if (!w) return;
    const widget = at(w.buffer, Number(line.dataset.o))?.find(x => x.id === Number(el.dataset.edWidget));
    return widget && { el, w, widget };
  };
  EdWidgetControls.wire(root, on, hit, (target, action) => {
    f.focus();
    use(f, target.w, target.widget, action);
  });
}

globalThis.EdWidgets = { active: b => !b.fileFormat?.binary && !b.minibuf && scan(b).size > 0, at, selected, use, key, html, wire };
})();
