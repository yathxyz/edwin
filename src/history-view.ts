/* History browsing never edits the subject: both the controls and the text in its window are
   disposable, read-only buffers. Only the explicit checkout/restore command changes the subject. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
const { CMD, D, intern, signal } = L;
const SIDE_MODE = 'history-view-mode', PREVIEW_MODE = 'history-preview-mode';
const LOCAL_SIDE_MODE = 'history-local-view-mode';
const PAGE = 160;

interface Target { anchor: Omit<EdHistoryInspect, 'offset'>; offset: number }
interface Journal {
  kind: 'journal';
  owner: EdHistoryOwner;
  wanted: Target | null;
  shown: EdRetainedVersion | null;
  writer?: string;
  running: boolean;
  restoring: boolean;
}
interface Tree {
  kind: 'tree';
  rows: UndoNodeInfo[];
  lanes: Uint8Array;
  indices: Map<number, number>;
  opening: number;
  index: number;
  page: number;
  shown: number | null;
  running: boolean;
  checkout?: { aborted: boolean };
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
  status: string;
  state: Tree | Journal;
}

const views = new Set<View>();
const ofBuffer = new WeakMap<EdBuffer, View>();
const frame = () => E.frame || E.implicit;
const liveFrame = (f: EdFrameState) => f === E.implicit || E.frames.some(x => x === f);
const line = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
const fail = (s: string): never => signal('user-error', s);
const clock = (at: number | null) => at === null ? 'unknown time' : new Date(at).toISOString();
const errorMessage = (e: unknown) => e instanceof Error ? e.message : Ed.errorText(e);

/* Metadata only: the replica tree is already local. Neither replay nor journal inspection
   (which returns the entire text at a version) belongs on the page-read path. */
Ed.historyView = (spec, b) => {
  if (spec.length !== 1 || spec[0] !== intern('history')) return fail('Expected #(history)');
  if (!(b instanceof Ed.Buffer) || b !== E.current || b.minibuf || b.excerpt || b.excerptList || b.restriction)
    return fail('History requires the current, widened source buffer');
  if (b.pendingUndo) return fail('Finish the pending edit before reading history');
  const online = () => !b.shared || (!!b.sync && Ed.sync.state === 'online' && !!globalThis.EdSharedHistory);
  if (!online()) return fail('Shared history is not connected');
  const ver = b.ver;
  let cursor: UndoMetadataCursor | null = EdHistory.entries(b);
  const opening = cursor.current, revision = `${opening}:${ver}:${b.sync?.historyEpoch ?? 0}`;
  return {
    valid: () => !!cursor && ver === b.ver && !b.restriction && online() && cursor.valid(),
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
  if (!views.has(v) || !liveFrame(v.frame) || !E.buffers.includes(v.source)) return false;
  if (!v.frame.tabs.includes(v.tab)) return false;
  const ws = Ed.leaves(v.tab.wroot);
  return ws.includes(v.sideWin) && v.sideWin.buffer === v.side && ws.includes(v.sourceWin) && v.sourceWin.buffer === v.preview;
}

function close(v: View, focus = false) {
  if (!views.delete(v)) return;
  cancelDiff(v);
  ofBuffer.delete(v.side); ofBuffer.delete(v.preview);
  v.opening = ''; v.selected = null;
  if (v.state.kind === 'tree') {
    if (v.state.checkout) v.state.checkout.aborted = true;
    v.state.rows.length = 0; v.state.indices.clear();
  }
  else { v.state.wanted = null; v.state.shown = null; }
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
  for (const b of [v.side, v.preview]) {
    if (E.buffers.includes(b)) L.call('kill-buffer', [b]);
    // Winner's saved configurations can still reference the buffers. Do not let them pin a preview.
    b.rope.reset(''); Ed.clearEditLog(b); Ed.clearUndo(b);
  }
  Ed.scheduleRender();
}

function sweep() { for (const v of views) if (!alive(v)) close(v); }
D('%history-view-sweep', '', 'Discard history views which no longer have their two windows.', () => { sweep(); return false; });
for (const hook of ['window-configuration-change-hook', 'buffer-list-update-hook']) L.addHook(hook, intern('%history-view-sweep'));
Ed.onFrameEvent(e => { if (e.type === 'blur' && views.size) sweep(); });

function generated(b: EdBuffer, text: string) {
  b.text = text; b.modified = false;
  Ed.clearUndo(b);
  // A generated display has no consumers of its discarded versions; caches can rebuild on a miss.
  Ed.clearEditLog(b);
}

function temp(name: string, mode: string) {
  const b = Ed.getBufferCreate(L.call('generate-new-buffer-name', [name]) as string);
  b.mode = mode; b.readOnly = true; b.evilState = 'motion';
  return b;
}

/* Stack-based preorder. A single-child edge does not widen the layout; even deeply nested forks
   have bounded indentation. Explicit links disambiguate forks below the indentation limit. */
function makeTree(b: EdBuffer): Tree {
  const nodes = EdHistory.nodes(b), opening = EdHistory.current(b), n = nodes.length;
  const indices = new Map<number, number>();
  for (let i = 0; i < n; i++) indices.set(nodes[i].id, i);
  const first = new Int32Array(n).fill(-1), next = new Int32Array(n).fill(-1), stack: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = nodes[i].parent, j = p === null ? undefined : indices.get(p);
    if (j === undefined) stack.push(i);
    else { next[i] = first[j]; first[j] = i; }
  }
  indices.clear();
  const rows: UndoNodeInfo[] = [], depths = new Uint8Array(n), lanes = new Uint8Array(n);
  while (stack.length) {
    const i = stack.pop()!, node = nodes[i], j = rows.length;
    rows.push(node); lanes[j] = depths[i]; indices.set(node.id, j);
    const child = first[i], depth = Math.min(5, depths[i] + Number(child !== -1 && next[child] !== -1));
    for (let k = child; k !== -1; k = next[k]) { depths[k] = depth; stack.push(k); }
  }
  return { kind: 'tree', rows, lanes, indices, opening, index: indices.get(opening) ?? 0, page: -1, shown: null, running: false };
}

function treeLine(t: Tree, i: number) {
  const { id, parent, preferred } = t.rows[i];
  const star = id === t.opening ? '*' : ' ';
  const edge = parent === null ? 'root' : `← #${parent}`;
  return `${star} ${'  '.repeat(t.lanes[i])}#${id}  ${edge}${preferred === null ? '' : `  → #${preferred}`}\n`;
}

function drawSide(v: View) {
  const t = v.state, title = t.kind === 'tree' ? 'Undo Tree' : t.owner.title;
  const swap = t.kind === 'tree' && (v.source.shared || Ed.hooks.retainedHistory?.(v.source)) ? ' · H journal' : '';
  const help = t.kind === 'tree' ? `n/p rows · [/] parent/redo · v node · d diff · R checkout · q quit${swap}`
    : 'n/p older/newer · v version · t time · G latest · d diff · R restore · q quit';
  const out = [`${title}: ${line(v.source.name)}\n${help}\n${v.status}\n`];
  if (t.kind === 'journal' && t.owner.writers) out.push('w filter by writer · U undo newest edit by selected writer\n');
  if (t.kind === 'tree') {
    t.page = Math.floor(t.index / PAGE) * PAGE;
    const end = Math.min(t.rows.length, t.page + PAGE);
    out.push(`Rows ${t.page + 1}–${end} of ${t.rows.length}  (* opening, → preferred redo)\n`);
    for (let i = t.page; i < end; i++) out.push(treeLine(t, i));
  }
  generated(v.side, out.join(''));
  if (t.kind === 'tree') pointTree(v, t);
  else { v.side.pt = v.sideWin.pt = 0; v.sideWin.start = 0; }
}

function status(v: View, text: string) {
  text = line(text);
  if (text === v.status) return;
  const p = Ed.lineStartB(v.side, 3);
  Ed.editText(v.side, p, v.status.length, text);
  Ed.clearUndo(v.side); Ed.clearEditLog(v.side);
  v.status = text;
}

function pointTree(v: View, t: Tree) {
  const p = Ed.lineStartB(v.side, t.index - t.page + 5);
  v.sideWin.pt = p;
  if (v.frame.sel === v.sideWin) v.side.pt = p;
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
  b.pt = w.pt = Math.min(point, b.rope.length);
  w.start = Math.min(start, b.rope.length);
  Ed.scheduleRender();
}

function cancelDiff(v: View) {
  clearTimeout(v.diffTimer);
  v.diffTimer = undefined;
}

function previewError(v: View, e: unknown) {
  status(v, errorMessage(e));
  if (v.diff && !v.diffReady) showPreview(v, 'No history diff available.\n');
}

function refreshPreview(v: View, reset = false) {
  const text = v.selected, s = v.state;
  if (!v.diff) {
    if (text !== null) showPreview(v, text, reset);
    return;
  }
  if (v.diffReady || v.diffTimer !== undefined) return;
  if (reset && (s.kind === 'tree' ? s.shown !== s.rows[s.index].id : s.wanted !== null || s.shown === null)) {
    showPreview(v, s.running ? 'Loading history…\n' : 'No history diff available.\n', true);
    return;
  }
  if (text === null) return;
  const work = diff(v.opening, text);
  function advance() {
    const result = work.next();
    if (result.done) {
      showPreview(v, result.value, reset);
      v.diffReady = true;
      return;
    }
    const timer = setTimeout(() => {
      if (v.diffTimer !== timer) return;
      v.diffTimer = undefined;
      if (!alive(v)) { close(v); return; }
      try { advance(); } catch (e) { previewError(v, e); }
    }, 0);
    v.diffTimer = timer;
  }
  // Tiny diffs fit in one slice. Long ones give a turn to input and redisplay between slices.
  advance();
  if (v.diffTimer !== undefined) showPreview(v, 'Computing history diff…\n', reset);
}

function present(v: View, text: string) {
  cancelDiff(v);
  v.selected = text; v.diffReady = false;
  refreshPreview(v);
}

function presentTree(v: View, t: Tree, node: UndoNodeInfo, text?: string) {
  status(v, `Node #${node.id} · ${clock(node.at)}${node.id === t.opening ? ' · opening state' : ''}`);
  if (text !== undefined) { present(v, text); t.shown = node.id; }
}

async function pumpTree(v: View, t: Tree) {
  t.running = true;
  try {
    while (alive(v)) {
      const node = t.rows[t.index];
      if (t.shown === node.id) return;
      try {
        const text = await EdHistory.text(v.source, node.id);
        if (!alive(v)) { close(v); return; }
        if (t.rows[t.index] !== node) continue;
        presentTree(v, t, node, text);
      } catch (e) {
        if (!alive(v)) { close(v); return; }
        if (t.rows[t.index] !== node) continue;
        previewError(v, e);
      }
      return;
    }
  } finally { t.running = false; }
}

function chooseTree(v: View, t: Tree, index: number) {
  if (t.checkout) fail('An undo checkout is already in progress');
  t.index = Math.max(0, Math.min(index, t.rows.length - 1));
  if (t.index < t.page || t.index >= t.page + PAGE) drawSide(v); else pointTree(v, t);
  const node = t.rows[t.index];
  if (t.shown === node.id) { presentTree(v, t, node); if (v.diff) refreshPreview(v); return; }
  cancelDiff(v);
  status(v, `Loading node #${node.id}…`);
  if (!t.running) void pumpTree(v, t);
}

function selectedRow(v: View, t: Tree) {
  const pos = v.frame.sel === v.sideWin ? v.side.pt : v.sideWin.pt;
  const row = Ed.lineNoB(v.side, pos) - 5;
  return row >= 0 && row < PAGE && t.page + row < t.rows.length ? t.page + row : t.index;
}

function journalOwner(b: EdBuffer): EdHistoryOwner | null {
  if (!b.shared) return Ed.hooks.retainedHistory?.(b) ?? null;
  const rpc = async (request: unknown) => {
    const reply = await Ed.sync.call({ cmd: 'buffer-history', buf: b.id as string, args: [request] });
    if (reply.error) throw new Error(reply.error.report);
    return reply.value;
  };
  return {
    title: 'Daemon Journal',
    writerLabel: by => Ed.sync.writerLabel(by),
    async inspect(request) { return await rpc({ action: 'inspect', ...request }) as EdRetainedVersion; },
    async restore({ version, latest, incarnation }) {
      if (b.inflight || b.queue?.length) fail('Wait for the source buffer’s edits to reach edwind');
      if (b.sver !== latest) fail('The journal has advanced; re-inspect before restoring');
      await rpc({ action: 'restore', version, latest, incarnation });
    },
  };
}

async function pumpJournal(v: View, j: Journal) {
  j.running = true;
  try {
    while (alive(v) && j.wanted) {
      const target = j.wanted, { anchor, offset } = target;
      const request: EdHistoryInspect = anchor.time !== undefined ? { time: anchor.time }
        : { ...anchor, ...(offset ? { offset } : {}) };
      try {
        const hit = await j.owner.inspect(request);
        if (!alive(v)) { close(v); return; }
        const want = j.wanted;
        if (want && want.anchor === anchor && (anchor.time !== undefined ? want.offset !== 0 : anchor.version === undefined && want !== target)) {
          // A counted step after an unresolved time/latest starts from the response's anchor.
          j.wanted = { anchor: { ...anchor, time: undefined, version: anchor.time === undefined ? hit.latest : hit.version }, offset: want.offset };
          continue;
        }
        if (want !== target) continue;
        status(v, `Version ${hit.version} · ${hit.oldest}–${hit.latest} retained · ${clock(hit.at)} · ${hit.by === null ? 'unknown writer' : j.owner.writerLabel(hit.by)}`);
        present(v, hit.text);
        j.shown = hit; j.wanted = null;
      } catch (e) {
        if (!alive(v)) { close(v); return; }
        if (j.wanted !== target) continue;
        j.wanted = null; j.shown = null;
        previewError(v, e);
      }
    }
  } finally { j.running = false; }
}

function ask(v: View, j: Journal, target: Target) {
  if (j.restoring) fail('A journal restore is already in progress');
  cancelDiff(v);
  j.wanted = target;
  j.writer = target.anchor.writer;
  status(v, 'Loading journal…');
  if (!j.running) void pumpJournal(v, j);
}

function step(v: View, delta: number) {
  if (!delta) return;
  const s = v.state;
  if (s.kind === 'tree') chooseTree(v, s, selectedRow(v, s) + delta);
  else {
    const base = s.wanted || { anchor: { version: s.shown?.version, writer: s.writer }, offset: 0 };
    const offset = Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, base.offset - delta));
    ask(v, s, { anchor: base.anchor, offset });
  }
}

async function checkoutTree(v: View, t: Tree, node: UndoNodeInfo) {
  const abort = t.checkout = { aborted: false };
  status(v, `Checking out node #${node.id}…`);
  try {
    await EdHistory.checkout(v.source, node.id, abort);
    if (!alive(v)) { close(v); return; }
    t.checkout = undefined;
    close(v, v.frame.sel === v.sideWin || v.frame.sel === v.sourceWin);
  } catch (e) {
    if (!alive(v)) { close(v); return; }
    status(v, errorMessage(e));
  } finally { t.checkout = undefined; }
}

async function restoreJournal(v: View, j: Journal, hit: EdRetainedVersion) {
  j.restoring = true;
  status(v, `Restoring journal version ${hit.version}…`);
  try {
    await j.owner.restore(hit);
    if (!alive(v)) { close(v); return; }
    close(v, v.frame.sel === v.sideWin || v.frame.sel === v.sourceWin);
    if (v.frame === frame()) Ed.message(`Restored journal version ${hit.version}`);
  } catch (e) {
    if (!alive(v)) { close(v); return; }
    status(v, errorMessage(e));
  } finally { j.restoring = false; }
}

function currentView() {
  const v = ofBuffer.get(E.current);
  return v && alive(v) ? v : fail('This is not an open history view');
}

function open(kind: 'tree' | 'journal') {
  let b = E.current, w = E.sel!;
  const candidate = ofBuffer.get(b), old = candidate && alive(candidate) ? candidate : undefined;
  const owner = kind === 'journal' ? journalOwner(old?.source ?? b) : null;
  if (!owner) kind = 'tree';
  if (old) {
    if (old.state.kind === kind) { Ed.selectWindow(old.sideWin); return false; }
    close(old, true); b = E.current; w = E.sel!;
  }
  if (!w || w.buffer !== b || b.minibuf) return fail('Open history from a window showing the source buffer');
  const state: Tree | Journal = owner ? { kind: 'journal', owner, wanted: null, shown: null, running: false, restoring: false } : makeTree(b);
  const opening = b.text, sourceStart = w.start;
  const side = temp(' *History*', owner?.writers ? LOCAL_SIDE_MODE : SIDE_MODE), preview = temp(' *History Preview*', PREVIEW_MODE);
  const sideWin = Ed.splitWindow(w, 'right'); sideWin.popup = true;
  const f = frame();
  const v: View = { frame: f, tab: f.tab, source: b, sourceWin: w, sourceStart, side, sideWin, preview, opening, selected: null,
    diff: false, diffReady: false, status: '', state };
  Ed.setWindowBuffer(side, sideWin); Ed.selectWindow(sideWin); Ed.setWindowBuffer(preview, w);
  views.add(v); ofBuffer.set(side, v); ofBuffer.set(preview, v);
  drawSide(v);
  if (state.kind === 'tree') {
    presentTree(v, state, state.rows[state.index], opening);
    preview.pt = w.pt = Math.min(b.pt, preview.rope.length);
    w.start = Math.min(sourceStart, preview.rope.length);
  } else {
    showPreview(v, 'Loading journal…\n');
    ask(v, state, { anchor: {}, offset: 0 });
  }
  return false;
}

CMD('undo-tree-visualize', '', '', 'Open a read-only side window for the buffer’s branching undo history.', () => open('tree'));
CMD('buffer-history', '', '', 'Browse the retained journal when the buffer’s owner keeps one, or this session’s branching undo history otherwise, without changing the buffer.', () => open('journal'));

for (const [name, direction] of [['next', 1], ['previous', -1]] as const) {
  CMD(`history-view-${name}`, 'p', '&optional COUNT', 'Preview COUNT rows away in the tree, or COUNT batches away in the journal.', ([n]: SchemeValue[]) => {
    step(currentView(), direction * Number(n === undefined ? 1 : n)); return false;
  });
}
for (const [name, edge] of [['parent', 'parent'], ['preferred', 'preferred']] as const) {
  CMD(`history-view-${name}`, 'p', '&optional COUNT', 'Preview COUNT edges along the parent or preferred redo branch.', ([n]: SchemeValue[]) => {
    const v = currentView(), t = v.state;
    if (t.kind !== 'tree') return fail('This view does not have branches');
    let i = selectedRow(v, t), count = Number(n === undefined ? 1 : n);
    const relation = count < 0 ? (edge === 'parent' ? 'preferred' : 'parent') : edge;
    for (count = Math.abs(count); count > 0; count--) {
      const id = t.rows[i][relation], j = id === null ? undefined : t.indices.get(id);
      if (j === undefined) break;
      i = j;
    }
    chooseTree(v, t, i); return false;
  });
}
CMD('history-view-preview', '', '', 'Preview the tree row at point or re-inspect the current journal version.', () => {
  const v = currentView(), s = v.state;
  if (s.kind === 'tree') chooseTree(v, s, selectedRow(v, s));
  else if (!s.wanted) ask(v, s, { anchor: { version: s.shown?.version, writer: s.writer }, offset: 0 });
  return false;
});
CMD('history-view-goto', 'sNode or version number: ', 'NUMBER', 'Preview a tree node or journal version by number.', ([arg]: SchemeValue[]) => {
  const v = currentView(), s = v.state, raw = String(arg).trim(), id = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id)) return fail('Enter a non-negative integer');
  if (s.kind === 'tree') {
    const i = s.indices.get(id);
    if (i === undefined) return fail(`No retained undo node #${id}`);
    chooseTree(v, s, i);
  } else ask(v, s, { anchor: { version: id }, offset: 0 });
  return false;
});
const agoUnits: Record<string, number> = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };
CMD('history-view-time', 'sJournal time (ISO, epoch ms, or e.g. 5 minutes ago): ', 'TIME', 'Preview the version at TIME (ISO 8601, epoch milliseconds, or a relative duration such as 5 minutes ago).', ([arg]: SchemeValue[]) => {
  const v = currentView(), s = v.state, raw = String(arg).trim();
  if (s.kind !== 'journal') return fail('This is not a retained journal');
  const relative = /^(\d+)\s+(second|minute|hour|day)s?\s+ago$/i.exec(raw);
  const time = relative ? Date.now() - Number(relative[1]) * agoUnits[relative[2].toLowerCase()]
    : /^-?\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  if (!Number.isSafeInteger(time)) return fail('Enter an ISO 8601 time, epoch milliseconds, or a duration such as 5 minutes ago');
  ask(v, s, { anchor: { time }, offset: 0 }); return false;
});
CMD('history-view-latest', '', '', 'Preview the latest retained journal version.', () => {
  const v = currentView(), s = v.state;
  if (s.kind !== 'journal') return fail('This is not a retained journal');
  ask(v, s, { anchor: {}, offset: 0 }); return false;
});
CMD('history-view-writer', async () => {
  const { state: s } = currentView();
  if (s.kind !== 'journal' || !s.owner.writers) return fail('This history does not support filtering by writer');
  return [await Ed.readMini('History writer (empty for all): ', '', () => s.owner.writers!())];
}, 'WRITER', 'Preview the newest retained local version by WRITER and step between that writer’s versions. An empty writer clears the filter.', ([arg]: SchemeValue[]) => {
  const v = currentView(), s = v.state, writer = String(arg);
  if (s.kind !== 'journal' || !s.owner.writers) return fail('This history does not support filtering by writer');
  if (writer && !s.owner.writers().includes(writer)) return fail('Choose a recorded writer');
  ask(v, s, { anchor: { writer: writer || undefined }, offset: 0 });
  return false;
});
CMD('history-view-undo-writer', '', '', 'Undo the newest retained local edit group by the writer of the selected version.', () => {
  const v = currentView(), s = v.state;
  if (s.kind !== 'journal' || !s.owner.undoWriter) return fail('This history does not support undo by writer');
  if (s.restoring || s.wanted || !s.shown) return fail('Wait for a journal preview before undoing');
  const writer = s.shown.by;
  if (typeof writer !== 'string') return fail('The selected version has no recorded writer');
  const result = s.owner.undoWriter(writer);
  if (result) {
    close(v, true);
    Ed.message(`Undo ${s.owner.writerLabel(writer)}${result.partial ? ' (partial)' : ''}`);
  } else status(v, 'No further undo information for that writer');
  return false;
});
CMD('history-view-diff', '', '', 'Toggle the diff from the text as it was when this view opened.', () => {
  const v = currentView();
  cancelDiff(v);
  v.diff = !v.diff;
  v.diffReady = false;
  refreshPreview(v, true);
  return false;
});
CMD('history-view-compare', '', '', 'Compare the selected historical version with the live buffer side by side.', async () => {
  const v = currentView(), s = v.state;
  let text: string, label: string;
  if (s.kind === 'tree') {
    const node = s.rows[selectedRow(v, s)];
    text = await EdHistory.text(v.source, node.id); label = `undo #${node.id}`;
  } else {
    if (!s.shown || s.wanted) return fail('Wait for a journal preview before comparing');
    text = s.shown.text; label = `version ${s.shown.version}`;
  }
  if (!alive(v) || frame() !== v.frame || E.sel !== v.sideWin) return fail('History view changed while reading');
  await EdSideDiff.open([{ name: `${v.source.name} ${label}`, text }, { buffer: v.source }], { focus: 1 });
  return false;
});
CMD('history-view-restore', '', '', 'Explicitly check out the previewed undo node or restore the previewed journal version.', () => {
  const v = currentView(), s = v.state, b = v.source;
  Ed.checkRO(b);
  if (s.kind === 'tree') {
    if (s.checkout) return fail('An undo checkout is already in progress');
    const node = s.rows[selectedRow(v, s)];
    if (s.shown !== node.id) return fail('Preview this node before checkout (RET)');
    void checkoutTree(v, s, node);
  } else {
    if (s.restoring) return fail('A journal restore is already in progress');
    const hit = s.shown;
    if (s.wanted || !hit) return fail('Wait for a journal preview before restoring');
    void restoreJournal(v, s, hit);
  }
  return false;
});
CMD('history-view-quit', '', '', 'Close the history view and return to the live source buffer.', () => { close(currentView(), true); return false; });

for (const [mode, label] of [[SIDE_MODE, 'History'], [LOCAL_SIDE_MODE, 'History'], [PREVIEW_MODE, 'History Preview']]) {
  Ed.modeParents.set(mode, 'special-mode'); Ed.MODE_NAMES[mode] = label;
  const map = new Ed.Keymap(mode + '-map');
  L.set(mode + '-map', map); E.aux.set(mode + ':motion', map); E.aux.set(mode + ':normal', map);
  Ed.defineKey(map, 'q', intern('history-view-quit'));
  if (mode !== PREVIEW_MODE) for (const [key, command] of [
    ['n', 'next'], ['j', 'next'], ['<down>', 'next'], ['C-n', 'next'],
    ['p', 'previous'], ['k', 'previous'], ['<up>', 'previous'], ['C-p', 'previous'],
    ['[', 'parent'], [']', 'preferred'], ['RET', 'preview'], ['v', 'goto'],
    ['t', 'time'], ['G', 'latest'], ['d', 'diff'], ['D', 'compare'], ['R', 'restore'],
  ]) Ed.defineKey(map, key, intern(`history-view-${command}`));
  if (mode !== PREVIEW_MODE) Ed.defineKey(map, 'H', intern('buffer-history'));
  if (mode === LOCAL_SIDE_MODE) {
    Ed.defineKey(map, 'w', intern('history-view-writer'));
    Ed.defineKey(map, 'U', intern('history-view-undo-writer'));
  }
}
for (const command of ['undo-tree-visualize', 'buffer-history', 'history-view-next', 'history-view-previous', 'history-view-parent', 'history-view-preferred', 'history-view-preview', 'history-view-goto', 'history-view-time', 'history-view-latest', 'history-view-writer', 'history-view-undo-writer', 'history-view-diff', 'history-view-compare', 'history-view-restore', 'history-view-quit'])
  L.put(intern(command), 'evil-repeat', intern('abort'));
})();
