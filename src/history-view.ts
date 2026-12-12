/* History browsing never edits the subject: both the controls and the text in its window are
   disposable, read-only buffers. Only the explicit checkout/restore command changes the subject. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
const { intern, signal } = L, D = L.D<SchemeProcedure>;
const SIDE_MODE = 'history-view-mode', PREVIEW_MODE = 'history-preview-mode';
const LOCAL_SIDE_MODE = 'history-local-view-mode';
const PAGE = 64;

/** Not a row or a node ID. Captures the route, window and backend before reading. */
class Route {
  __print() { return '#<history-route>'; }
  readonly frame = frame();
  readonly tab = this.frame.tab;
  readonly win = E.sel!;
  readonly origin = E.current;
  old = ofBuffer.get(this.origin);
  readonly source = this.old?.source ?? this.origin;
  readonly file = this.source.file;
  readonly id = this.source.id;
  readonly shared = this.source.shared;
  readonly sync = this.source.sync;
  readonly incarnation = this.sync?.incarnation;
  readonly endpoint = this.sync?.owner;
  readonly socket = Ed.sync?.sock;
  readonly fileIdentity = this.source.meta?.fileIdentity;
  readonly epoch = connection;
  readonly ver = this.source.ver;
  readonly journal = journalOwner(this.source);
  tree?: UndoMetadataCursor;
  view?: View;
  closed = false;
}
interface View {
  frame: EdFrameState;
  tab: EdTab;
  source: EdBuffer;
  sourceWin: EdWindow;
  sourceStart: number;
  side: EdBuffer;
  sideWin: EdWindow;
  preview: EdBuffer;
  opening: string;
  selected: string | null;
  diff: boolean;
  diffReady: boolean;
  diffTimer?: number;
  diffQuit?: () => void;
  status: string;
  route: Route;
  sideVer: number;
  previewVer: number;
  first: number;
  ids: number[];
  placing?: boolean;
  shown?: number | EdRetainedVersion;
  request?: object;
  busy?: () => void;
  journalRead?: Issued;
  replaying?: boolean;
  stop?: () => void;
}

const views = new Set<View>();
const ofBuffer = new WeakMap<EdBuffer, View>();
const frame = () => E.frame || E.implicit;
const liveFrame = (f: EdFrameState) => f === E.implicit || E.frames.some(x => x === f);
const line = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
const fail = (s: string): never => signal('user-error', s);
const clock = (at: number | null) => at === null ? 'unknown time' : new Date(at).toISOString();
const errorMessage = (e: unknown) => e instanceof Error ? e.message : Ed.errorText(e);
let connection = 0, online = Ed.sync?.state === 'online';
Ed.sync?.on('state', state => {
  if (state === 'online') online = true;
  else if (online && state === 'offline') {
    online = false; connection++;
    for (const v of views) {
      cancelDiff(v); v.stop?.(); v.stop = undefined; v.request = undefined;
      v.busy?.();
    }
  }
});
function widened(b: EdBuffer) {
  return !b.minibuf && !b.excerpt && !b.excerptList && !b.restriction && !b.pendingUndo;
}
function sameRoute(r: Route) {
  const b = r.source;
  return !r.closed && r.epoch === connection && liveFrame(r.frame) && r.frame.tabs.includes(r.tab) && E.buffers.includes(b) && widened(b)
    && b.file === r.file && b.id === r.id && b.shared === r.shared && b.sync === r.sync
    && b.meta?.fileIdentity === r.fileIdentity
    && (r.tree || !r.journal?.valid || r.journal.valid())
    && (!r.shared || (Ed.sync.state === 'online' && Ed.sync.sock === r.socket &&
      !!b.sync && b.sync.owner === r.endpoint && b.sync.incarnation === r.incarnation &&
      !b.sync.opening && !b.sync.snap && Ed.sync.buffers.get(r.id as string) === b))
    && (!r.tree || (r.tree.valid() && b.ver === r.ver));
}
const reportBuffers = new WeakMap<EdBuffer, { name: string; mode: string }>();
function owned(b: EdBuffer, ver: number) {
  const receipt = reportBuffers.get(b);
  return receipt?.name === b.name && receipt.mode === b.mode && b.ver === ver && b.readOnly &&
    !b.modified && !b.file && !b.shared && !b.sync && widened(b);
}
const ownedSide = (v: View) => owned(v.side, v.sideVer);
const ownedPreview = (v: View) => owned(v.preview, v.previewVer);
function intact(v: View) {
  return alive(v) && sameRoute(v.route) && ownedSide(v) && ownedPreview(v);
}
function checked(raw: SchemeValue): Route {
  if (Ed.proc?.replaying() || globalThis.EdCursors?.replaying()) return fail('Cannot use a history report during replay');
  if (!(raw instanceof Route) || raw.frame !== frame() || !(raw.view ? intact(raw.view) : sameRoute(raw)))
    return fail('History source or report changed; reopen history');
  if (!raw.view && (raw.frame.tab !== raw.tab || E.current !== raw.origin || E.sel !== raw.win ||
      raw.win.buffer !== raw.origin || (raw.old && !intact(raw.old)))) return fail('History window changed while reading');
  return raw;
}
interface Issued { route: Route; first: number; ids: number[]; generation?: object; hit?: EdRetainedVersion }
const issued = new WeakMap<EdViewSource, Issued>();
const integer = (x: SchemeValue): x is number => typeof x === 'number' && Number.isSafeInteger(x);

/* Tree pages inspect only indexed metadata. A journal stream inspects exactly
   one version; its text and restore receipt never enter the Scheme row. */
Ed.historyView = (spec, b) => {
  if (spec.length > 1) {
    const r = checked(spec[1]), j = r.journal, tree = r.tree;
    if (b !== (r.view ? r.frame : r.origin)) return fail('History report belongs to another window or frame');
    let start = 0, end = 0, request: EdHistoryInspect | undefined;
    if (spec[2] === intern('page') && spec.length === 4 && tree && integer(spec[3]) && spec[3] >= 0 && spec[3] < tree.size) {
      start = spec[3]; end = Math.min(tree.size, start + PAGE);
    } else if (spec[2] === intern('version') && spec.length === 7 && j && !tree) {
      const [, , , version, time, writer, offset] = spec;
      if (!(version === false || integer(version) && version >= 0) || !(time === false || integer(time)) ||
          !(writer === false || typeof writer === 'string' && writer.length <= 256 && j.writers) || !integer(offset)) return fail('Invalid journal seek');
      request = { ...(typeof version === 'number' ? { version } : {}), ...(typeof time === 'number' ? { time } : {}),
        ...(typeof writer === 'string' ? { writer } : {}), ...(offset ? { offset } : {}) };
    } else return fail('Invalid history report page');
    const receipt: Issued = { route: r, first: start, ids: [] };
    const cancel: EdPromptCancel | undefined = request && { cancelled: false, onCancel: null };
    let pos = start, closed = false;
    const source: EdViewSource = {
      valid: () => !closed && (r.view ? intact(r.view) : sameRoute(r)),
      async read(n, ms) {
        if (request) {
          if (r.view && !receipt.generation) return fail('Journal refresh requires an owned pull');
          const ver = r.source.ver;
          let hit: EdRetainedVersion;
          try { hit = await j!.inspect(request, cancel); }
          catch (error) { return fail(errorMessage(error)); }
          if (closed || !sameRoute(r) || r.source.ver !== ver) return fail('Journal source changed during inspection');
          receipt.hit = hit;
          return { rows: [[hit.version, hit.incarnation, [hit.oldest, hit.latest, clock(hit.at), hit.by === null ? 'unknown writer' : line(j!.writerLabel(hit.by))]]], done: true };
        }
        const rows: EdViewRow[] = [], until = performance.now() + ms;
        do {
          const node = tree!.at(pos++);
          receipt.ids.push(node.id);
          rows.push([node.id, r.ver, [node.parent ?? false, node.preferred ?? false, clock(node.at), node.id === tree!.current, node.lane]]);
        } while (pos < end && rows.length < n && performance.now() < until);
        return { rows, done: pos === end };
      },
      close() {
        closed = true; receipt.hit = undefined; receipt.ids = [];
        if (cancel) { cancel.cancelled = true; cancel.onCancel?.(); cancel.onCancel = null; }
      },
    };
    issued.set(source, receipt);
    return source;
  }
  if (spec.length !== 1 || spec[0] !== intern('history')) return fail('Expected #(history)');
  if (!(b instanceof Ed.Buffer) || b !== E.current || !widened(b))
    return fail('History requires the current, widened source buffer');
  const file = b.file, id = b.id, shared = b.shared, sync = b.sync;
  const online = () => !b.shared || (!!b.sync && Ed.sync.state === 'online' && !!globalThis.EdSharedHistory);
  if (!online()) return fail('Shared history is not connected');
  const ver = b.ver;
  let cursor: UndoMetadataCursor | null = EdHistory.entries(b);
  const opening = cursor.current, revision = `${opening}:${ver}:${b.sync?.historyEpoch ?? 0}`;
  return {
    valid: () => !!cursor && ver === b.ver && widened(b) && online() && b.file === file && b.id === id &&
      b.shared === shared && b.sync === sync && cursor.valid(),
    async read(limit, ms) {
      const rows: EdViewRow[] = [], end = performance.now() + ms;
      do {
        const n = cursor?.next();
        if (!n) return { rows, done: true };
        rows.push([n.id, revision, [n.parent ?? false, n.preferred ?? false, n.at, n.id === opening]]);
      } while (rows.length < limit && performance.now() < end);
      return { rows, done: false };
    },
    close() { cursor = null; },
  };
};

function alive(v: View) {
  if (!views.has(v) || !liveFrame(v.frame) || !Ed.bufferLive(v.source) || !Ed.bufferLive(v.side) || !Ed.bufferLive(v.preview)) return false;
  if (!v.frame.tabs.includes(v.tab)) return false;
  const ws = Ed.leaves(v.tab.wroot);
  return ws.includes(v.sideWin) && v.sideWin.buffer === v.side && ws.includes(v.sourceWin) && v.sourceWin.buffer === v.preview;
}

function discard(b: EdBuffer, ver: number) {
  if (!owned(b, ver)) return;
  if (Ed.bufferLive(b)) L.call('kill-buffer', [b]);
  // Saved configurations may still hold the old object. Never wipe a buffer
  // which survived kill-buffer or was repurposed by its hooks.
  if (!Ed.bufferLive(b) && owned(b, ver)) { b.rope.reset(''); Ed.clearEditLog(b); Ed.clearUndo(b); }
}

function close(v: View, focus = false) {
  if (!views.delete(v)) return;
  cancelDiff(v);
  ofBuffer.delete(v.side); ofBuffer.delete(v.preview);
  v.opening = ''; v.selected = null;
  v.route.closed = true; v.route.tree = undefined; v.route.view = undefined;
  v.request = undefined; v.shown = undefined; v.ids = [];
  v.stop?.(); v.stop = undefined;
  v.busy?.();
  if (liveFrame(v.frame) && v.frame.tab === v.tab) {
    const current = E.current, active = v.frame === frame();
    try {
      Ed.withFrame(v.frame, () => {
        const ws = Ed.windowList(), sourceLive = E.buffers.includes(v.source);
        const sourceShown = sourceLive && ws.includes(v.sourceWin) && v.sourceWin.buffer === v.preview;
        if (sourceShown) {
          Ed.setWindowBuffer(v.source, v.sourceWin);
          v.sourceWin.start = Math.min(v.sourceStart, v.source.rope.length);
          if (focus || E.sel === v.sideWin) Ed.selectWindow(v.sourceWin);
        }
        if (ws.includes(v.sideWin) && v.sideWin.buffer === v.side) {
          if (ws.length > 1) Ed.deleteWindow(v.sideWin);
          else if (sourceLive) { Ed.setWindowBuffer(v.source, v.sideWin); v.sideWin.popup = false; }
        }
      });
    } finally { if (!active) E.current = current; }
  }
  discard(v.side, v.sideVer); discard(v.preview, v.previewVer);
  Ed.scheduleRender();
}

function sweep() { for (const v of views) if (!v.placing && !alive(v)) close(v); }
D('%history-view-sweep', '', 'Discard history views which no longer have their two windows.', () => { sweep(); return false; });
for (const hook of ['window-configuration-change-hook', 'buffer-list-update-hook']) L.addHook(hook, intern('%history-view-sweep'));
Ed.onFrameEvent(e => { if (e.type === 'blur' && views.size) sweep(); });

function generated(b: EdBuffer, text: string, start?: number, length = 0) {
  const saved = E.inhibitModHooks;
  E.inhibitModHooks = true; // Hooks must not shift a row while the host is binding its identity.
  try { if (start === undefined) b.text = text; else Ed.editText(b, start, length, text); }
  finally { E.inhibitModHooks = saved; }
  b.modified = false; Ed.clearUndo(b);
  // A generated display has no consumers of its discarded versions; caches can rebuild on a miss.
  Ed.clearEditLog(b);
}

function temp(name: string, mode: string, text: string) {
  const b = Ed.freshBuffer(name);
  b.mode = mode; b.readOnly = true; b.evilState = 'motion';
  b.rope.reset(text); // Detached: no readers, log or undo history yet.
  reportBuffers.set(b, { name: b.name, mode });
  return b;
}


function status(v: View, text: string) {
  text = line(text);
  if (text === v.status) return;
  const p = Ed.lineStartB(v.side, 3);
  generated(v.side, text, p, v.status.length);
  v.sideVer = v.side.ver;
  v.status = text;
}


type Hunk = { a: number; b: number; old: number; next: number };
const DIFF_SLICE = 16 * 1024, DIFF_CHARS = 64 * 1024, DIFF_ROWS = 1000, DIFF_LINE = 1024;
const LINE_BLOCK = 4096;

/* Index line ends without copying the text or allocating a string per line. Fixed-size blocks
   avoid a large allocation/copy in any one slice as the index grows. */
class DiffLines {
  text: string;
  count = 0;
  private ends: Uint32Array[] = [];
  constructor(text: string) { this.text = text; }
  add(end: number) {
    const i = this.count++, j = i % LINE_BLOCK;
    if (!j) this.ends.push(new Uint32Array(Math.min(this.text.length, LINE_BLOCK)));
    this.ends[Math.floor(i / LINE_BLOCK)][j] = end;
  }
  end(i: number) {
    return i < 0 ? 0 : this.ends[Math.floor(i / LINE_BLOCK)][i % LINE_BLOCK];
  }
}

/* Count both characters and lines against the same slice budget. Checking for equal lines must
   also be resumable: a single unterminated line can be as large as the entire buffer. */
function* diff(old: string, selected: string): Generator<void, string> {
  let budget = DIFF_SLICE;
  function* index(text: string): Generator<void, DiffLines> {
    const result = new DiffLines(text);
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) result.add(i + 1);
      if (--budget === 0) { budget = DIFF_SLICE; yield; }
    }
    if (text.length > result.end(result.count - 1)) result.add(text.length);
    return result;
  }
  const a = yield* index(old), b = yield* index(selected);
  function* common(ai: number, bi: number, max: number, step = 1): Generator<void, number> {
    let n = 0;
    for (; n < max; n++, ai += step, bi += step) {
      if (--budget === 0) { budget = DIFF_SLICE; yield; }
      const ae = a.end(ai), be = b.end(bi);
      let ap = a.end(ai - 1), bp = b.end(bi - 1);
      if (ae - ap !== be - bp) break;
      for (; ap < ae; ap++, bp++) {
        if (--budget === 0) { budget = DIFF_SLICE; yield; }
        if (old.charCodeAt(ap) !== selected.charCodeAt(bp)) return n;
      }
    }
    return n;
  }

  let na = a.count, nb = b.count;
  const pre = yield* common(0, 0, Math.min(na, nb));
  if (pre === na && pre === nb) return 'No changes from opening state.\n';
  const post = yield* common(na - 1, nb - 1, Math.min(na, nb) - pre, -1);
  na -= post; nb -= post;

  /* Bounded Myers search keeps sparse changes in separate hunks. Above the distance cap the
     differing middle is a single replacement, rendered with the same preview limits. */
  function* hunks(): Generator<void, Hunk[]> {
    if (pre < na && pre < nb) {
      const cap = 64, zero = cap + 1, path = new Int32Array(2 * cap + 3), trace: Int32Array[] = [];
      for (let d = 0; d <= cap; d++) {
        trace.push(path.slice());
        for (let k = -d; k <= d; k += 2) {
          let x = k === -d || (k !== d && path[zero + k - 1] < path[zero + k + 1]) ? path[zero + k + 1] : path[zero + k - 1] + 1;
          let y = x - k;
          const same = yield* common(x + pre, y + pre, Math.min(na - x, nb - y) - pre);
          x += same; y += same;
          path[zero + k] = x;
          if (x + pre < na || y + pre < nb) continue;
          const edits: Hunk[] = [];
          for (let dd = d; dd > 0; dd--) {
            const prev = trace[dd], diag = x - y;
            const down = diag === -dd || (diag !== dd && prev[zero + diag - 1] < prev[zero + diag + 1]);
            const px = prev[zero + diag + (down ? 1 : -1)], py = px - diag + (down ? -1 : 1);
            edits.push({ a: px + pre, b: py + pre, old: px + pre + Number(!down), next: py + pre + Number(down) });
            x = px; y = py;
          }
          return edits.reverse();
        }
      }
    }
    return [{ a: pre, b: pre, old: na, next: nb }];
  }
  return renderDiff(a, b, yield* hunks());
}

function renderDiff(a: DiffLines, b: DiffLines, edits: Hunk[]) {
  const heading = '--- opening state\n+++ selected history\n', out = [heading];
  const notice = '\\ Diff preview truncated (lines shortened or omitted).\n';
  const noNewline = '\\ No newline at end of file\n';
  const rowLimit = DIFF_ROWS - 1, unitLimit = DIFF_CHARS - notice.length;
  let rows = 2, units = heading.length, shortened = false;
  const context = 2;
  const range = (from: number, to: number) => `${from + Number(to > from)},${to - from}`;
  function add(text: string, n = 1, reserveRows = 0, reserveUnits = 0) {
    if (rows + n > rowLimit - reserveRows || units + text.length > unitLimit - reserveUnits) return false;
    out.push(text); rows += n; units += text.length;
    return true;
  }
  function emit(prefix: string, src: DiffLines, from: number, to: number, reserveRows = 0, reserveUnits = 0) {
    for (let i = from; i < to; i++) {
      const start = src.end(i - 1), end = src.end(i);
      const newline = src.text.charCodeAt(end - 1) === 10;
      const stop = end - Number(newline);
      if (stop - start > DIFF_LINE) {
        let cut = start + DIFF_LINE;
        const c = src.text.charCodeAt(cut - 1);
        if (c >= 0xD800 && c <= 0xDBFF) cut--;
        if (!add(prefix + src.text.slice(start, cut) + '…\n', 1, reserveRows, reserveUnits)) return false;
        shortened = true;
      } else if (!add(prefix + src.text.slice(start, stop) + '\n' + (newline ? '' : noNewline), newline ? 1 : 2, reserveRows, reserveUnits)) {
        return false;
      }
    }
    return true;
  }
  /* On the large-replacement fallback, reserve up to half of the remaining budget for the
     added side. Use only what the bounded added prefix actually needs, so short sides don't
     displace potentially useful removals. */
  function reserveAdded(from: number, to: number) {
    const maxRows = (rowLimit - rows) / 2, maxUnits = (unitLimit - units) / 2;
    let r = 0, u = 0;
    for (let i = from; i < to; i++) {
      const end = b.end(i), newline = b.text.charCodeAt(end - 1) === 10;
      const size = end - b.end(i - 1) - Number(newline);
      const marker = !newline && size <= DIFF_LINE;
      const width = Math.min(size, DIFF_LINE + 1) + 2 + (marker ? noNewline.length : 0);
      const height = marker ? 2 : 1;
      if (r + height > maxRows || u + width > maxUnits) break;
      r += height; u += width;
    }
    return [r, u];
  }
  function render() {
    for (let i = 0; i < edits.length;) {
      const start = i, first = edits[i];
      while (++i < edits.length && edits[i].a - edits[i - 1].old <= context * 2) { /* join adjacent contexts */ }
      const last = edits[i - 1], before = Math.min(context, first.a), after = Math.min(context, a.count - last.old);
      let pos = first.a - before;
      if (!add(`@@ -${range(pos, last.old + after)} +${range(first.b - before, last.next + after)} @@\n`)) return false;
      for (let j = start; j < i; j++) {
        const h = edits[j];
        if (!emit(' ', a, pos, h.a)) return false;
        if (h.a < h.old && h.b < h.next) {
          const [r, u] = reserveAdded(h.b, h.next);
          if (!emit('-', a, h.a, h.old, r, u)) shortened = true;
        } else if (!emit('-', a, h.a, h.old)) return false;
        if (!emit('+', b, h.b, h.next)) return false;
        pos = h.old;
      }
      if (!emit(' ', a, pos, last.old + after)) return false;
    }
    return true;
  }
  if (!render() || shortened) out.push(notice);
  return out.join('');
}

function showPreview(v: View, text: string, reset = false) {
  const w = v.sourceWin, b = v.preview;
  const point = reset ? (v.diff ? 0 : v.source.pt) : v.frame.sel === w ? b.pt : w.pt;
  const start = reset ? (v.diff ? 0 : v.sourceStart) : w.start;
  generated(b, text);
  v.previewVer = b.ver;
  b.pt = w.pt = Math.min(point, b.rope.length);
  w.start = Math.min(start, b.rope.length);
  Ed.scheduleRender();
}

function cancelDiff(v: View) {
  clearTimeout(v.diffTimer);
  v.diffTimer = undefined;
  v.diffQuit?.(); v.diffQuit = undefined;
}

function previewError(v: View, e: unknown) {
  status(v, errorMessage(e));
  if (v.diff && !v.diffReady) showPreview(v, 'No history diff available.\n');
}

function refreshPreview(v: View, reset = false) {
  const text = v.selected;
  if (!v.diff) {
    if (text !== null) showPreview(v, text, reset);
    return;
  }
  if (v.diffReady || v.diffTimer !== undefined) return;
  if (reset && v.request) {
    showPreview(v, 'Loading history…\n', true);
    return;
  }
  if (text === null) return;
  const work = diff(v.opening, text);
  function advance() {
    const result = work.next();
    if (result.done) {
      v.diffQuit?.(); v.diffQuit = undefined;
      showPreview(v, result.value, reset);
      v.diffReady = true;
      return;
    }
    const timer = setTimeout(() => {
      if (v.diffTimer !== timer) return;
      v.diffTimer = undefined;
      if (!intact(v)) { cancelDiff(v); return; }
      try { advance(); } catch (e) { cancelDiff(v); previewError(v, e); }
    }, 0);
    v.diffTimer = timer;
  }
  // Tiny diffs fit in one slice. Long ones give a turn to input and redisplay between slices.
  advance();
  if (v.diffTimer !== undefined) {
    showPreview(v, 'Computing history diff…\n', reset);
    v.diffQuit = Ed.onForegroundQuit(() => {
      cancelDiff(v);
      if (intact(v)) showPreview(v, 'History diff cancelled.\n', true);
      return true;
    }, v.frame);
  }
}

function present(v: View, text: string) {
  cancelDiff(v);
  v.selected = text; v.diffReady = false;
  refreshPreview(v);
}


function journalOwner(b: EdBuffer): EdHistoryOwner | null {
  if (!b.shared) return Ed.hooks.retainedHistory?.(b) ?? null;
  const caller = E.frame;
  const rpc = async (request: unknown, cancel?: EdPromptCancel) => {
    const reply = await Ed.sync.call({ cmd: 'buffer-history', buf: b.id as string, args: [request], frame: caller, cancel });
    if (!b.shared || Ed.sync.state !== 'online' || Ed.sync.buffers.get(b.id as string) !== b) fail('Journal source disconnected');
    if (reply.error?.condition === 'quit') L.quit(true);
    if (reply.error) throw new Error(reply.error.report);
    return reply.value;
  };
  return {
    title: 'Daemon Journal',
    writerLabel: by => Ed.sync.writerLabel(by),
    async inspect(request, cancel) { return await rpc({ action: 'inspect', ...request }, cancel) as EdRetainedVersion; },
    async restore({ version, latest, incarnation }, cancel) {
      if (b.inflight || b.queue?.length) fail('Wait for the source buffer’s edits to reach edwind');
      if (b.sver !== latest) fail('The journal has advanced; re-inspect before restoring');
      await rpc({ action: 'restore', version, latest, incarnation }, cancel);
    },
  };
}

function current() {
  if (Ed.proc?.replaying() || globalThis.EdCursors?.replaying()) return fail('Cannot use a history report during replay');
  const v = ofBuffer.get(E.current);
  if (!v || !alive(v) || frame() !== v.frame || v.frame.tab !== v.tab ||
      !(E.sel === v.sideWin && E.current === v.side || E.sel === v.sourceWin && E.current === v.preview))
    return fail('This is not the selected history view');
  return v;
}
function installed(raw: SchemeValue) {
  return checked(raw).view ?? fail('History report is no longer available');
}
function active(raw: SchemeValue) {
  const v = current();
  return v === installed(raw) ? v : fail('History selection changed');
}
function restoreWindow(w: EdWindow) {
  const { buffer, start, prev } = w, point = w === E.sel ? buffer.pt : w.pt;
  return () => {
    if (w.buffer !== buffer) Ed.setWindowBuffer(buffer, w);
    w.pt = point; if (E.sel === w) buffer.pt = point;
    w.start = start; w.prev = prev;
  };
}
function install(r: Route, stream: SchemeValue, p: Issued, text: string, label: string) {
  const old = r.old, w = old?.sourceWin ?? r.win, b = r.source;
  const { first, ids, hit } = p;
  const side = temp(' *History*', !r.tree && r.journal?.writers ? LOCAL_SIDE_MODE : SIDE_MODE, text);
  const preview = temp(' *History Preview*', PREVIEW_MODE, hit?.text ?? '');
  // Name generation runs replaceable Scheme. Recheck both reservations and
  // the capture after it, before moving a window or retiring the old report.
  checked(r);
  Ed.viewStreams.check(stream);
  if (r.view || b.ver !== r.ver) return fail('History changed while opening');
  if (Ed.getBuffer(side.name) || Ed.getBuffer(preview.name)) return fail('History buffer name no longer fresh');
  if (w.dedicated || old?.sideWin.dedicated) return fail('Cannot display history in a dedicated window');
  const opening = b.text, sourceStart = old?.sourceStart ?? w.start;
  const rollbackSource = restoreWindow(w), rollbackSide = old && restoreWindow(old.sideWin);
  const sideWin = old?.sideWin ?? Ed.splitWindow(w, 'right');
  if (!old) sideWin.popup = true;
  if (hit) { side.pt = Ed.lineStartB(side, 3); preview.pt = Math.min(b.pt, preview.rope.length); }
  Ed.registerBuffer(side); Ed.registerBuffer(preview);
  if (old) old.placing = true;
  try {
    Ed.setWindowBuffer(side, sideWin); Ed.selectWindow(sideWin); Ed.setWindowBuffer(preview, w);
    if (r.view || !sameRoute(r) || b.ver !== r.ver || w.buffer !== preview || sideWin.buffer !== side ||
        E.sel !== sideWin || E.current !== side || !owned(side, 0) || !owned(preview, 0))
      fail('History source or report changed during placement');
    if (hit) w.start = Math.min(sourceStart, preview.rope.length);
  } catch (error) {
    if (rollbackSide) rollbackSide(); else Ed.deleteWindow(sideWin, false);
    rollbackSource(); Ed.selectWindow(r.win, true);
    discard(side, 0); discard(preview, 0);
    throw error;
  } finally { if (old) old.placing = false; }
  const v: View = { route: r, frame: r.frame, tab: r.tab, source: b, sourceWin: w, sourceStart, side, sideWin,
    preview, opening, shown: hit, selected: hit?.text ?? null, diff: false, diffReady: false, status: label,
    sideVer: side.ver, previewVer: preview.ver, ids, first };
  views.add(v); ofBuffer.set(side, v); ofBuffer.set(preview, v); r.view = v;
  if (old) { r.old = undefined; close(old); }
  Ed.scheduleRender();
}
function selectedRank(v: View) {
  if (v.frame.sel !== v.sideWin) return fail('Select a history row');
  const row = Ed.lineNoB(v.side, v.side.pt) - 5;
  return row >= 0 && row < v.ids.length ? v.first + row : fail('Point is not on an undo node row');
}
function compareId(v: View) {
  if (v.route.tree) return v.ids[selectedRank(v) - v.first];
  if (v.request || typeof v.shown !== 'object' || Ed.lineNoB(v.side, v.side.pt) !== 3 ||
      Number(/^Version (\d+) ·/.exec(v.status)?.[1]) !== v.shown.version) return fail('Point is not on the inspected journal version row');
  return v.shown.version;
}
function safeText(value: SchemeValue, max: number) {
  return typeof value === 'string' && value.length <= max ? value : fail('Invalid history presentation');
}
D('%history-capture', '', 'Capture the current source, its window and its retained journal owner.', () => {
  const r = new Route();
  if (r.old) active(r.old.route);
  if (!r.win || !widened(r.source)) return fail('History requires a window showing a widened source buffer');
  checked(r);
  return [r, line(r.source.name), r.journal ? line(r.journal.title) : false, !!r.journal?.writers,
    r.old?.route ?? false];
});
D('%history-current', '', 'The history route in the selected window only.', () => current().route);
D('%history-focus!', 'CAPTURE', 'Refocus only the report at the captured origin.', ([raw]) => {
  const old = checked(raw).old ?? fail('History view changed');
  Ed.selectWindow(active(old.route).sideWin); return false;
});
D('%history-index', 'ROUTE', 'Pin the retained preorder index and its opening node; read only rank and size.', ([raw]) => {
  const r = checked(raw);
  if (r.view || r.ver !== r.source.ver) return fail('Undo tree changed while opening');
  r.tree = EdHistory.entries(r.source);
  return [r.tree.rank(r.tree.current), r.tree.size];
});
D('%history-rank', 'ROUTE NODE', 'Seek to a retained ID in the pinned index.', ([raw, id]) => {
  const r = checked(raw);
  if (!integer(id) || !r.tree) return fail('Expected a retained undo node number');
  return r.tree.rank(id);
});
D('%history-edge', 'ROUTE RANK EDGE COUNT', 'Follow bounded parent/preferred edges on this exact index.', ([raw, rank, edge, n]) => {
  const t = checked(raw).tree;
  if (!t || !integer(rank) || rank < 0 || rank >= t.size || !integer(n) || n < 0 ||
      !(edge === intern('parent') || edge === intern('preferred'))) return fail('Invalid undo branch seek');
  return t.follow(rank, edge === intern('parent'), n);
});
D('%history-point-row', 'ROUTE', 'Read the row under point in its unchanged report.', ([raw]) => selectedRank(active(raw)));
D('%history-publish!', 'ROUTE STREAM HEADER STATUS RANGE LINES', 'Bind lines to the private identities issued for this page.', ([raw, stream, header, label, range, lines]) => {
  const r = checked(raw);
  if (r.view && active(raw).busy) return fail('History update in progress');
  const top = safeText(header, 8192), statusLine = line(safeText(label, 8192)), detail = line(safeText(range, 8192));
  if (top.split('\n').length !== 2 || (r.tree && !detail) || !Array.isArray(lines) || lines.length > PAGE)
    return fail('Invalid report header, range or page');
  const p = issued.get(Ed.viewStreams.check(stream));
  if (!p || p.route !== r || (r.tree ? p.ids.length !== Math.min(PAGE, r.tree.size - p.first) || p.ids.length !== lines.length :
      !r.journal || r.view || lines.length !== 0 || !p.hit || r.source.ver !== r.ver ||
      Number(/^Version (\d+) ·/.exec(statusLine)?.[1]) !== p.hit.version)) return fail('Expected this route’s issued page');
  for (let i = 0; i < lines.length; i++) {
    const text = safeText(lines[i], 256);
    if (text !== line(text) || Number(/^[* ] +#([0-9]+) /.exec(text)?.[1]) !== p.ids[i]) return fail('Row no longer matches the issued node');
  }
  const text = `${top}\n${statusLine}\n${detail ? detail + '\n' : ''}${lines.length ? lines.join('\n') + '\n' : ''}`;
  if (!r.view) install(r, stream, p, text, statusLine);
  else {
    const v = r.view;
    generated(v.side, text);
    v.first = p.first; v.ids = p.ids; v.status = statusLine; v.sideVer = v.side.ver;
  }
  return false;
});
interface TreeRequest { id: number; label: string }
function choose(v: View, rank: number, label: string, loading: string) {
  if (v.busy) return fail('An undo checkout is in progress');
  const id = v.ids[rank - v.first];
  if (id === undefined) return fail('Node is not on the published page');
  if (Number(/^Node #(\d+) ·/.exec(label)?.[1]) !== id) return fail('Node label does not match the published row');
  const point = Ed.lineStartB(v.side, rank - v.first + 5);
  v.sideWin.pt = point;
  if (v.frame.sel === v.sideWin) v.side.pt = point;
  const initial = v.shown === undefined && id === v.route.tree!.current;
  if (initial || id === v.shown) {
    v.request = undefined; status(v, label);
    if (initial) { v.shown = id; v.selected = v.opening; refreshPreview(v, true); }
    else refreshPreview(v);
    return;
  }
  cancelDiff(v); status(v, loading);
  v.request = { id, label } satisfies TreeRequest;
  if (v.replaying) return;
  v.replaying = true;
  const off = Ed.onForegroundQuit(() => {
    if (!v.request) return false;
    v.request = undefined;
    if (intact(v)) status(v, 'History preview cancelled');
    return true;
  }, v.frame);
  v.stop = off;
  void (async () => {
    try {
      while (v.request && intact(v)) {
        const request = v.request as TreeRequest;
        try {
          const text = await EdHistory.text(v.source, request.id);
          if (!intact(v) || v.request !== request) continue;
          v.request = undefined; v.shown = request.id; status(v, request.label); present(v, text);
        } catch (error) {
          if (!intact(v) || v.request !== request) continue;
          v.request = undefined; previewError(v, error);
        }
      }
    } finally { off(); if (v.stop === off) v.stop = undefined; v.replaying = false; }
  })();
}
D('%history-select!', 'ROUTE RANK STATUS LOADING', 'Preview a position in the bound page without editing the source.', ([raw, rank, label, loading]) => {
  const v = active(raw);
  if (!v.route.tree || !integer(rank)) return fail('Expected a tree row');
  choose(v, rank, safeText(label, 2048), safeText(loading, 256)); return false;
});
D('%history-journal-begin!', 'ROUTE', 'Mark a journal navigation pending; no earlier preview authorizes a restore.', ([raw]) => {
  const v = installed(raw);
  if (v.route.tree || v.busy) return fail('Journal unavailable or restore in progress');
  v.request = {}; cancelDiff(v); status(v, 'Loading journal…'); return false;
});
D('%history-background!', 'ROUTE STREAM REQUEST', 'Start the report’s single background inspection without blocking other keys.', ([raw, stream, req]) => {
  const v = installed(raw);
  const p = issued.get(Ed.viewStreams.check(stream));
  if (!p || p.route !== v.route || v.route.tree || !v.request || p.generation) return fail('Invalid journal stream');
  p.generation = v.request; v.journalRead = p;
  Ed.viewStreams.tie(stream, v.side);
  const off = Ed.onForegroundQuit(() => { Ed.viewStreams.release(stream); return true; }, v.frame);
  const stop = () => { off(); Ed.viewStreams.release(stream); };
  v.stop = stop;
  void Ed.callWithEditorIO(intern('history--pull'), [raw, stream, req], 'background').catch(err => {
    if (intact(v) && v.stop === stop) { v.request = undefined; previewError(v, err); }
  }).finally(() => { stop(); if (v.stop === stop) v.stop = undefined; });
  return false;
});
D('%history-journal-present!', 'ROUTE STREAM STATUS', 'Install only the inspected version belonging to this route and pull.', ([raw, stream, label]) => {
  const v = installed(raw), p = issued.get(Ed.viewStreams.check(stream));
  if (!p || p !== v.journalRead || p.route !== v.route || !p.hit || p.generation !== v.request) return fail('Journal version expired');
  const s = safeText(label, 8192);
  if (Number(/^Version (\d+) ·/.exec(s)?.[1]) !== p.hit.version) return fail('Journal label does not match the inspected version');
  v.shown = p.hit; v.request = undefined; v.journalRead = undefined;
  status(v, s); present(v, p.hit.text); return false;
});
D('%history-journal-error!', 'ROUTE MESSAGE', 'Finish a refused pull without replacing the old version.', ([raw, msg]) => {
  const v = installed(raw); v.request = undefined; status(v, safeText(msg, 8192)); return false;
});
D('%history-writers', 'ROUTE', 'Recorded writer names from the selected local journal.', ([raw]) => {
  const r = active(raw).route;
  if (r.tree || !r.journal?.writers) return fail('This history does not support filtering by writer');
  return L.listOf(r.journal.writers());
});
D('%history-iso-time', 'TEXT', 'Parse an absolute journal timestamp using the host clock’s ISO and zone rules.', ([arg]) => {
  const time = Date.parse(safeText(arg, 256));
  return Number.isSafeInteger(time) ? time : false;
});
D('%history-diff!', 'ROUTE ENABLED', 'Render a bounded diff of privately held preview text or restore the plain preview.', ([r, on]) => {
  const v = active(r);
  cancelDiff(v); v.diff = on === true; v.diffReady = false; refreshPreview(v, true); return false;
});
const compare = D('%history-compare!', 'ROUTE', 'Compare the live source with the issued version or node under point.',
  () => signal('cannot-block', 'History comparison needs a suspending editor thread'));
compare.gen = function* ([raw]) {
  if (!L.S.canSuspendHere()) return compare([raw]) as SchemeValue;
  const v = active(raw), r = v.route;
  if (v.frame.sel !== v.sideWin) return fail('Select a history row to compare');
  const id = compareId(v), hit = v.shown;
  L.S.threadState!.viewFrame = v.frame;
  const text = r.tree ? hit === id && v.selected !== null ? v.selected :
    (yield new L.S.Block(EdHistory.text(v.source, id), 'history text')) as string : (hit as EdRetainedVersion).text;
  let cancelled = false;
  const validate = () => {
    if (cancelled || active(raw) !== v || v.frame.sel !== v.sideWin || id !== compareId(v) ||
        (!r.tree && v.shown !== hit)) fail('History selection changed while comparing');
  };
  validate();
  try {
    yield new L.S.Block(EdSideDiff.open([{ name: `${v.source.name} ${r.tree ? 'undo #' + id : 'version ' + (hit as EdRetainedVersion).version}`,
      text }, { buffer: v.source }], { focus: 1, validate }), 'history comparison');
    return false;
  } finally { cancelled = true; }
};
D('%history-apply!', 'ROUTE ACTION', 'Apply only the previewed private node or retained version at the current, unchanged report row.', ([raw, action]) => {
  const v = active(raw), r = v.route, hit = v.shown;
  if (v.frame.sel !== v.sideWin || v.busy || v.request || hit === undefined) return fail('Wait for a history preview before restoring');
  Ed.checkRO(v.source);
  if (r.tree && (typeof hit !== 'number' || hit !== v.ids[selectedRank(v) - v.first])) return fail('Preview this node before checkout (RET)');
  if (!r.tree && typeof hit !== 'object') return fail('No inspected journal version');
  if (action === intern('writer')) {
    if (!r.journal?.undoWriter || typeof hit !== 'object' || typeof hit.by !== 'string') return fail('No previewed writer in this journal');
    const result = r.journal.undoWriter(hit.by, hit);
    if (result) { close(v, true); Ed.message(`Undo ${r.journal.writerLabel(hit.by)}${result.partial ? ' (partial)' : ''}`); }
    else status(v, 'No further undo information for that writer');
    return false;
  }
  if (action !== intern('restore')) return fail('Unknown history action');
  const previous = v.status;
  let stopped = false;
  const displayOK = () => alive(v) && ownedSide(v) && ownedPreview(v) &&
    v.side.ver === v.sideVer && v.preview.ver === v.previewVer && !v.side.restriction && !v.preview.restriction;
  const valid = () => displayOK() && widened(v.source) && v.source.file === r.file &&
    v.source.id === r.id && v.source.shared === r.shared && v.source.meta?.fileIdentity === r.fileIdentity &&
    v.source.sync === r.sync && v.source.sync?.incarnation === r.incarnation && connection === r.epoch;
  const cancel: EdPromptCancel = { get cancelled() { return stopped || !valid(); }, onCancel: null };
  const stop = v.busy = () => { if (!stopped) { stopped = true; cancel.onCancel?.(); } };
  const off = Ed.onForegroundQuit(() => { stop(); return true; }, v.frame);
  const pending = typeof hit === 'number' ? `Checking out node #${hit}…` : `Restoring journal version ${hit.version}…`;
  // Cancellation is a request, not the result: only the backend knows whether it crossed the commit point.
  void (async () => {
    try {
      status(v, pending);
      if (typeof hit === 'number') await EdHistory.checkout(v.source, hit, { get aborted() { return cancel.cancelled; } });
      else await r.journal!.restore(hit, cancel);
      if (valid()) close(v, v.frame.sel === v.sideWin || v.frame.sel === v.sourceWin);
      if (typeof hit !== 'number' && liveFrame(v.frame))
        Ed.withFrame(v.frame, () => Ed.message(`Restored journal version ${hit.version}`));
    } catch (err) {
      if (displayOK()) status(v, stopped && L.isQuit(err) ? previous : errorMessage(err));
    } finally { off(); v.busy = undefined; }
  })();
  return false;
});
D('%history-dismiss!', '', 'Release only this window’s history report and pending work.', () => { close(current(), true); return false; });
})();
