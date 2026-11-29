/* History browsing never edits the subject: both the controls and the text in its window are
   disposable, read-only buffers. Only the explicit checkout/restore command changes the subject. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
const { CMD, D, intern, signal } = L;
const SIDE_MODE = 'history-view-mode', PREVIEW_MODE = 'history-preview-mode';
const PAGE = 160;

type Inspect = { action: 'inspect'; version?: number; offset?: number; time?: number };
type Restore = { action: 'restore'; version: number; latest: number; incarnation: string };
interface JournalRecord {
  version: number;
  latest: number;
  oldest: number;
  at: number | null;
  by: unknown;
  text: string;
  incarnation: string;
}
interface Target { anchor: { version?: number; time?: number }; offset: number }
interface Journal {
  kind: 'journal';
  wanted: Target | null;
  shown: JournalRecord | null;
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
}
interface View {
  frame: EdFrameState;
  source: EdBuffer;
  sourceWin: EdWindow;
  sourceStart: number;
  side: EdBuffer;
  sideWin: EdWindow;
  preview: EdBuffer;
  opening: string;
  selected: string | null;
  diff: boolean;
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

function alive(v: View) {
  if (!views.has(v) || !liveFrame(v.frame) || !E.buffers.includes(v.source)) return false;
  const ws = Ed.leaves(v.frame.wroot);
  return ws.includes(v.sideWin) && v.sideWin.buffer === v.side && ws.includes(v.sourceWin) && v.sourceWin.buffer === v.preview;
}

function close(v: View, focus = false) {
  if (!views.delete(v)) return;
  ofBuffer.delete(v.side); ofBuffer.delete(v.preview);
  v.opening = ''; v.selected = null;
  if (v.state.kind === 'tree') { v.state.rows.length = 0; v.state.indices.clear(); }
  else { v.state.wanted = null; v.state.shown = null; }
  if (liveFrame(v.frame)) {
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
    b.rope.reset(''); b.log.length = 0; Ed.clearUndo(b);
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
  b.log.length = 0;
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
  const t = v.state, title = t.kind === 'tree' ? 'Undo Tree' : 'Daemon Journal';
  const swap = v.source.shared ? ' · H journal' : '';
  const help = t.kind === 'tree' ? `n/p rows · [/] parent/redo · v node · d diff · R checkout · q quit${swap}`
    : 'n/p older/newer · v version · t time · G latest · d diff · R restore · q quit';
  const out = [`${title}: ${line(v.source.name)}\n${help}\n${v.status}\n`];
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
  Ed.clearUndo(v.side); v.side.log.length = 0;
  v.status = text;
}

function pointTree(v: View, t: Tree) {
  const p = Ed.lineStartB(v.side, t.index - t.page + 5);
  v.sideWin.pt = p;
  if (v.frame.sel === v.sideWin) v.side.pt = p;
}

type Hunk = { a: number; b: number; old: number; next: number };
const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) || [];

/* A small bounded Myers search keeps sparse changes in separate hunks, including two distant edits.
   Past the distance cap the differing middle is a single replacement; work remains linear in text size. */
function hunks(a: string[], b: string[]): Hunk[] {
  let pre = 0, na = a.length, nb = b.length;
  while (pre < na && pre < nb && a[pre] === b[pre]) pre++;
  while (na > pre && nb > pre && a[na - 1] === b[nb - 1]) { na--; nb--; }
  if (pre === na || pre === nb) return [{ a: pre, b: pre, old: na, next: nb }];
  const cap = 64, zero = cap + 1, path = new Int32Array(2 * cap + 3), trace: Int32Array[] = [];
  for (let d = 0; d <= cap; d++) {
    trace.push(path.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && path[zero + k - 1] < path[zero + k + 1]) ? path[zero + k + 1] : path[zero + k - 1] + 1;
      let y = x - k;
      while (x + pre < na && y + pre < nb && a[x + pre] === b[y + pre]) { x++; y++; }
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
  return [{ a: pre, b: pre, old: na, next: nb }];
}

function diff(old: string, selected: string) {
  if (old === selected) return 'No changes from opening state.\n';
  const a = lines(old), b = lines(selected), edits = hunks(a, b), out = ['--- opening state\n+++ selected history\n'];
  const context = 2;
  const range = (from: number, to: number) => `${from + Number(to > from)},${to - from}`;
  function emit(prefix: string, src: string[], from: number, to: number) {
    for (let i = from; i < to; i++) {
      const s = src[i]; out.push(prefix, s);
      if (!s.endsWith('\n')) out.push('\n\\ No newline at end of file\n');
    }
  }
  for (let i = 0; i < edits.length;) {
    const start = i, first = edits[i];
    while (++i < edits.length && edits[i].a - edits[i - 1].old <= context * 2) { /* join adjacent contexts */ }
    const last = edits[i - 1], before = Math.min(context, first.a), after = Math.min(context, a.length - last.old);
    let pos = first.a - before;
    out.push(`@@ -${range(pos, last.old + after)} +${range(first.b - before, last.next + after)} @@\n`);
    for (let j = start; j < i; j++) {
      const h = edits[j];
      emit(' ', a, pos, h.a); emit('-', a, h.a, h.old); emit('+', b, h.b, h.next);
      pos = h.old;
    }
    emit(' ', a, pos, last.old + after);
  }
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

function present(v: View, text: string, reset = false) {
  v.selected = text;
  showPreview(v, v.diff ? diff(v.opening, text) : text, reset);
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
        status(v, errorMessage(e));
      }
      return;
    }
  } finally { t.running = false; }
}

function chooseTree(v: View, t: Tree, index: number) {
  t.index = Math.max(0, Math.min(index, t.rows.length - 1));
  if (t.index < t.page || t.index >= t.page + PAGE) drawSide(v); else pointTree(v, t);
  const node = t.rows[t.index];
  if (t.shown === node.id) { presentTree(v, t, node); return; }
  status(v, `Loading node #${node.id}…`);
  if (!t.running) void pumpTree(v, t);
}

function selectedRow(v: View, t: Tree) {
  const pos = v.frame.sel === v.sideWin ? v.side.pt : v.sideWin.pt;
  const row = Ed.lineNoB(v.side, pos) - 5;
  return row >= 0 && row < PAGE && t.page + row < t.rows.length ? t.page + row : t.index;
}

function rpc(v: View, request: Inspect | Restore) {
  return Ed.sync.call({ cmd: 'buffer-history', buf: v.source.id as string, args: [request] });
}

async function pumpJournal(v: View, j: Journal) {
  j.running = true;
  try {
    while (alive(v) && j.wanted) {
      const target = j.wanted, { anchor, offset } = target;
      const request: Inspect = anchor.time !== undefined ? { action: 'inspect', time: anchor.time }
        : { action: 'inspect', ...(anchor.version === undefined ? {} : { version: anchor.version }), ...(offset ? { offset } : {}) };
      try {
        const reply = await rpc(v, request);
        if (!alive(v)) { close(v); return; }
        if (reply.error) throw new Error(reply.error.report);
        const hit = reply.value as JournalRecord;
        const want = j.wanted;
        if (want && want.anchor === anchor && (anchor.time !== undefined ? want.offset !== 0 : anchor.version === undefined && want !== target)) {
          // A counted step after an unresolved time/latest starts from the response's anchor.
          j.wanted = { anchor: { version: anchor.time === undefined ? hit.latest : hit.version }, offset: want.offset };
          continue;
        }
        if (want !== target) continue;
        status(v, `Version ${hit.version} · ${hit.oldest}–${hit.latest} retained · ${clock(hit.at)} · ${hit.by ? Ed.sync.writerLabel(hit.by) : 'unknown writer'}`);
        present(v, hit.text);
        j.shown = hit; j.wanted = null;
      } catch (e) {
        if (!alive(v)) { close(v); return; }
        if (j.wanted !== target) continue;
        j.wanted = null; j.shown = null;
        status(v, errorMessage(e));
      }
    }
  } finally { j.running = false; }
}

function ask(v: View, j: Journal, target: Target) {
  if (j.restoring) fail('A journal restore is already in progress');
  j.wanted = target;
  status(v, 'Loading journal…');
  if (!j.running) void pumpJournal(v, j);
}

function step(v: View, delta: number) {
  if (!delta) return;
  const s = v.state;
  if (s.kind === 'tree') chooseTree(v, s, selectedRow(v, s) + delta);
  else {
    const base = s.wanted || { anchor: { version: s.shown?.version }, offset: 0 };
    const offset = Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, base.offset - delta));
    ask(v, s, { anchor: base.anchor, offset });
  }
}

async function restoreJournal(v: View, j: Journal, hit: JournalRecord) {
  j.restoring = true;
  status(v, `Restoring journal version ${hit.version}…`);
  try {
    const r = await rpc(v, { action: 'restore', version: hit.version, latest: hit.latest, incarnation: hit.incarnation });
    if (!alive(v)) { close(v); return; }
    if (r.error) throw new Error(r.error.report);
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
  const old = ofBuffer.get(b);
  if (old && alive(old)) {
    if (old.state.kind === kind) { Ed.selectWindow(old.sideWin); return false; }
    if (kind === 'journal' && !old.source.shared) return fail('This buffer is not shared with edwind');
    close(old, true); b = E.current; w = E.sel!;
  }
  if (kind === 'journal' && !b.shared) return fail('This buffer is not shared with edwind');
  if (!w || w.buffer !== b || b.minibuf) return fail('Open history from a window showing the source buffer');
  const state = kind === 'tree' ? makeTree(b) : { kind, wanted: null, shown: null, running: false, restoring: false };
  const opening = b.text, sourceStart = w.start;
  const side = temp(' *History*', SIDE_MODE), preview = temp(' *History Preview*', PREVIEW_MODE);
  const sideWin = Ed.splitWindow(w, 'right'); sideWin.popup = true;
  const v: View = { frame: frame(), source: b, sourceWin: w, sourceStart, side, sideWin, preview, opening, selected: null, diff: false, status: '', state };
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
CMD('buffer-history', '', '', 'Scrub the daemon’s retained journal for this shared buffer without changing it.', () => open('journal'));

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
  else if (!s.wanted) ask(v, s, { anchor: { version: s.shown?.version }, offset: 0 });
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
  if (s.kind !== 'journal') return fail('This is not a daemon journal');
  const relative = /^(\d+)\s+(second|minute|hour|day)s?\s+ago$/i.exec(raw);
  const time = relative ? Date.now() - Number(relative[1]) * agoUnits[relative[2].toLowerCase()]
    : /^-?\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
  if (!Number.isSafeInteger(time)) return fail('Enter an ISO 8601 time, epoch milliseconds, or a duration such as 5 minutes ago');
  ask(v, s, { anchor: { time }, offset: 0 }); return false;
});
CMD('history-view-latest', '', '', 'Preview the latest daemon journal version.', () => {
  const v = currentView(), s = v.state;
  if (s.kind !== 'journal') return fail('This is not a daemon journal');
  ask(v, s, { anchor: {}, offset: 0 }); return false;
});
CMD('history-view-diff', '', '', 'Toggle the diff from the text as it was when this view opened.', () => {
  const v = currentView();
  v.diff = !v.diff;
  if (v.selected !== null) present(v, v.selected, true);
  return false;
});
CMD('history-view-restore', '', '', 'Explicitly check out the previewed undo node or restore the previewed journal version.', () => {
  const v = currentView(), s = v.state, b = v.source;
  Ed.checkRO(b);
  if (s.kind === 'tree') {
    const node = s.rows[selectedRow(v, s)];
    if (s.shown !== node.id) return fail('Preview this node before checkout (RET)');
    EdHistory.checkout(b, node.id); close(v, true);
  } else {
    if (s.restoring) return fail('A journal restore is already in progress');
    const hit = s.shown;
    if (s.wanted || !hit) return fail('Wait for a journal preview before restoring');
    if (b.inflight || b.queue?.length) return fail('Wait for the source buffer’s edits to reach edwind');
    if (b.sver !== hit.latest) return fail('The journal has advanced; re-inspect before restoring');
    void restoreJournal(v, s, hit);
  }
  return false;
});
CMD('history-view-quit', '', '', 'Close the history view and return to the live source buffer.', () => { close(currentView(), true); return false; });

for (const [mode, label] of [[SIDE_MODE, 'History'], [PREVIEW_MODE, 'History Preview']]) {
  Ed.modeParents.set(mode, 'special-mode'); Ed.MODE_NAMES[mode] = label;
  const map = new Ed.Keymap(mode + '-map');
  L.set(mode + '-map', map); E.aux.set(mode + ':motion', map); E.aux.set(mode + ':normal', map);
  Ed.defineKey(map, 'q', intern('history-view-quit'));
  if (mode === SIDE_MODE) for (const [key, command] of [
    ['n', 'next'], ['j', 'next'], ['<down>', 'next'], ['C-n', 'next'],
    ['p', 'previous'], ['k', 'previous'], ['<up>', 'previous'], ['C-p', 'previous'],
    ['[', 'parent'], [']', 'preferred'], ['RET', 'preview'], ['v', 'goto'],
    ['t', 'time'], ['G', 'latest'], ['d', 'diff'], ['R', 'restore'],
  ]) Ed.defineKey(map, key, intern(`history-view-${command}`));
  if (mode === SIDE_MODE) Ed.defineKey(map, 'H', intern('buffer-history'));
}
for (const command of ['undo-tree-visualize', 'buffer-history', 'history-view-next', 'history-view-previous', 'history-view-parent', 'history-view-preferred', 'history-view-preview', 'history-view-goto', 'history-view-time', 'history-view-latest', 'history-view-diff', 'history-view-restore', 'history-view-quit'])
  L.put(intern(command), 'evil-repeat', intern('abort'));
})();
