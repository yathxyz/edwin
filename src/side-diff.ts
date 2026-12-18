/* A session is owned by a transient tab. The panes edit ordinary buffers; only redisplay sees alignment. */

(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const { D, intern, signal } = L;
const A = globalThis.EdSideDiffAlgorithm, P = globalThis.EdSideDiffAlignment;
const fail = (message: string): never => signal('user-error', message);
const frame = () => E.frame || E.implicit;
const MAX_BYTES = 16 * 1024 * 1024;
const WORKER_AT = 64 * 1024;
const DEBOUNCE = 100;
interface Jump { window: EdWindow; point: number; row: number }
interface Session {
  frame: EdFrameState;
  tab: EdTab | null;
  windows: EdWindow[];
  buffers: EdBuffer[];
  roles?: {
    snapshots: EdBuffer[];
    working: { buffer: EdBuffer; id: EdBuffer['id']; file: EdBuffer['file'] }[];
  };
  conflict?: { version: number; ranges: SideDiffConflict[] };
  ignoreWhitespace: boolean;
  ignoreCase: boolean;
  pairs: SideDiffSuccess[];
  projection: SideDiffAlignment | null;
  versions: number[];
  top: number;
  rows: number;
  anchor?: { marker: EdMarker; column: number; inset: number };
  jump?: Jump;
  manual?: { window: EdWindow; point: number };
  timer?: number;
  jobs: EdPoolPromise<SideDiffResult>[];
  generation: number;
  pending: boolean;
  error?: string;
  closed: boolean;
}
const tabs = new WeakMap<EdTab, Session>();
const panes = new WeakMap<EdWindow, { session: Session; column: number }>();
const invalid = 'Comparison panes changed; close the comparison tab and open it again';
const watches = new WeakMap<EdBuffer, Set<Session>>();
const keymap = (name: string) => { const m = L.get(name); return m instanceof Ed.Keymap ? m : null; };

function roleProblem(s: Session) {
  const { roles } = s;
  if (!roles) return;
  if (!roles.snapshots.every(Ed.tabs.snapshotIntact)) return 'Comparison snapshot pane changed';
  if (!roles.working.every(({ buffer: b, id, file }) => b.id === id && b.file === file &&
      !b.shared && !b.excerpt && !b.excerptList && !b.restriction && !b.fileFormat?.binary))
    return 'Comparison working pane changed affiliation';
}
function checkRoles(s: Session) {
  const error = roleProblem(s);
  if (error) signal('stale-view-stream', error);
}

function intact(s: Session) {
  const root = s.tab?.wroot;
  return root instanceof Ed.Split && root.dir === 'h' && root.children.length === s.windows.length &&
    s.windows.every((w, i) => root.children[i] === w && w.buffer === s.buffers[i] && Ed.bufferLive(w.buffer)) &&
    !roleProblem(s);
}
function invalidate(s: Session) {
  dispose(s);
  notice(s, invalid);
}
function checkIntact(s: Session) {
  if (s.closed) return false;
  if (intact(s)) return true;
  invalidate(s);
  return false;
}
function pane(w: EdWindow) {
  const p = panes.get(w);
  if (p && p.session.frame.tab === p.session.tab && checkIntact(p.session)) return p;
  return null;
}
function current() {
  const w = E.sel, p = w && pane(w);
  if (!w || !p || w.buffer !== E.current) return fail(tabs.has(frame().tab) ? invalid : 'Not in a comparison pane');
  requireSingleCursor(w);
  return { ...p, window: w, buffer: w.buffer };
}
function ready(s: Session) {
  if (!checkIntact(s)) return fail(invalid);
  if (s.pending) return fail('Comparison is updating; try again when it is ready');
  if (s.error || !s.projection) return fail(s.error || 'No comparison available');
  if (!fresh(s)) return fail('Comparison is updating; try again when it is ready');
  return s.projection;
}
function line(b: EdBuffer, point: number) { return Ed.lineNoB(b, Math.min(point, b.rope.length)) - 1; }
// Unlike lineStartB, an exclusive bound beyond the last real line denotes EOF.
function start(b: EdBuffer, index: number) { return index > b.rope.newlines() ? b.rope.length : Ed.lineStartB(b, index + 1); }
function tail(b: EdBuffer) { return !b.rope.length || b.rope.charCodeAt(b.rope.length - 1) === 10; }
function rowOf(c: SideDiffColumn, b: EdBuffer, point: number) { return c.rows[Math.min(c.rows.length - 1, line(b, point))] ?? 0; }
function posAt(c: SideDiffColumn, b: EdBuffer, row: number) { return start(b, P.lowerBound(c.rows, row)); }
function fresh(s: Session) { return s.buffers.every((b, i) => b.ver === s.versions[i]); }
function clampTop(s: Session, top: number) { return Math.max(0, Math.min(Math.max(0, s.projection!.count - 1), top)); }

function rememberTop(s: Session, i: number) {
  if (!s.projection || !fresh(s)) return;
  const c = s.projection.columns[i], b = s.buffers[i];
  if (!c.rows.length) return;
  const n = Math.min(c.rows.length - 1, P.lowerBound(c.rows, s.top));
  let a = s.anchor;
  if (!a || a.column !== i) {
    a?.marker.release();
    a = s.anchor = { column: i, marker: new Ed.Marker(b, null, 'after'), inset: 0 };
  }
  a.marker.set(b, start(b, n));
  a.inset = c.rows[n] - s.top;
}
function prepare(w: EdWindow, point: number, rows: number) {
  const p = pane(w);
  if (!p?.session.projection || !fresh(p.session) || p.session.pending) return;
  const { session: s, column: i } = p;
  s.rows = rows;
  const c = s.projection!.columns[i];
  const j = s.jump, row = j?.window === w && j.point === point ? j.row : rowOf(c, w.buffer, point);
  const mode = s.frame.recenter;
  const manual = s.manual?.window === w && s.manual.point === point;
  if (mode || !manual) {
    s.manual = undefined;
    let top = s.top;
    if (mode === 'top') top = row;
    else if (mode === 'bottom') top = row - rows + 1;
    else if (mode || row < top || row >= top + rows) top = row - Math.floor(rows / 2);
    s.top = clampTop(s, top);
  }
  s.frame.recenter = null;
  rememberTop(s, i);
}
function viewport(w: EdWindow, rows: number): SideDiffViewport | null {
  const p = pane(w);
  if (!p) return null;
  const { session: s, column: i } = p, b = w.buffer;
  const a = s.projection;
  if (s.pending || !a || !fresh(s)) {
    return { entries: [{ pos: w.start, gap: true, tone: '', message: s.error ?? 'Updating comparison…' }], from: w.start, count: 0 };
  }
  const c = a.columns[i];
  let from = posAt(c, b, s.top), count = 0;
  const entries: SideDiffRowView[] = [];
  let words: SideDiffViewport['words'];
  for (let r = s.top, end = Math.min(a.count, r + rows); r < end; r++) {
    const n = c.lines[r];
    const cursorOnEmpty = r === 0 && !b.rope.length;
    const gap = n < 0 && !cursorOnEmpty;
    const pos = gap ? posAt(c, b, r) : start(b, Math.max(0, n));
    entries.push({ gap, pos, tone: P.tone(c, r) });
    if (!gap) {
      if (!count++) from = pos;
      const spans = c.words.get(r);
      if (spans) (words ??= new Map()).set(pos, spans);
    }
  }
  return { entries, from, count, words };
}
function scroll(w: EdWindow, by: number, movePoint = false) {
  const p = pane(w), a = p?.session.projection;
  if (!p) return false;
  if (!a || p.session.pending || !fresh(p.session)) return true;
  const s = p.session, selected = s.frame.sel;
  if (!selected) return false;
  const active = pane(selected);
  if (!active || active.session !== s) return false;
  s.top = clampTop(s, s.top + by);
  s.jump = undefined;
  const c = a.columns[active.column], b = selected.buffer;
  const ownsPoint = s.frame === frame();
  const point = ownsPoint ? b.pt : selected.pt;
  const lo = P.lowerBound(c.rows, s.top), hi = P.lowerBound(c.rows, s.top + s.rows);
  if (lo < hi && !s.frame.mini) {
    const currentRow = rowOf(c, b, point);
    const targetRow = movePoint && w === selected ? currentRow + by : currentRow;
    const target = Math.max(lo, Math.min(hi - 1, P.lowerBound(c.rows, targetRow)));
    if (target !== line(b, point)) {
      selected.pt = start(b, target);
      if (ownsPoint) { b.pt = selected.pt; Ed.hooks.clampPoint?.(b); }
    }
  }
  s.manual = { window: selected, point: ownsPoint ? b.pt : selected.pt };
  rememberTop(s, active.column);
  Ed.scheduleRender();
  return true;
}

function requireSingleCursor(w: EdWindow | null) {
  if (w && (globalThis.EdCursors?.count(w) ?? 1) > 1) fail('Comparison commands require one cursor; cancel the extra cursors first');
}
function validateText(text: string, name: string) {
  if (text.includes('\0')) fail(`Binary file or buffer cannot be compared: ${name}`);
  return text;
}
function readLocal(path: string, maxBytes: number, mode: SideDiffDiskRead = 'visit') {
  if (path.startsWith('/ssh:')) return fail('Side-by-side diff does not read /ssh: files');
  const files = Ed.host.files;
  if (!files) {
    const text = Ed.Store.get(path);
    return text === null ? null : validateText(text, path);
  }
  const resolved = files.resolve(path), followLinks = mode !== 'visit-no-follow';
  let disk: EdDecodedFile | string | null;
  try {
    if (mode !== 'snapshot' && files.readForBoundedVisit) {
      disk = files.readForBoundedVisit(resolved, maxBytes, followLinks);
    } else {
      const name = followLinks ? files.truename(resolved) : resolved;
      disk = files.readRegularDisk ? files.readRegularDisk(name, maxBytes) : files.readRegular(name, maxBytes);
    }
  }
  catch (e) { return fail(`Cannot compare ${path}: ${Ed.errorText(e)}`); }
  if (typeof disk === 'string') validateText(disk, path);
  else if (disk?.binary) fail(`Binary file cannot be compared: ${path}`);
  return disk;
}
function assertUnchanged(f: EdFrameState, tab: EdTab) {
  if (frame() !== f || f.tab !== tab) fail('Tab changed while opening the comparison');
}
async function fileBuffer(path: string) {
  if (!path) return fail('Enter a file name');
  if (path.startsWith('/ssh:')) return fail('Side-by-side diff does not read /ssh: files');
  const served = Ed.hooks.servedFileId?.(path) ?? (!Ed.host.files && Ed.sync?.ready ? path : null);
  if (served !== null) {
    const b = await Ed.sync.open(served, { boundedBytes: MAX_BYTES });
    if (!b) return fail(`File does not exist: ${path}`);
    if (b.fileFormat?.binary) return fail(`Binary file cannot be compared: ${path}`);
    return b;
  }
  const disk = readLocal(path, MAX_BYTES);
  if (disk === null) return fail(`File does not exist: ${path}`);
  const b = Ed.openLocalFile(path, false, () => disk);
  if (!b) return fail(`Cannot visit ${path}`);
  return b;
}
async function openFiles(left: string, right: string, readOnly = false) {
  const f = frame(), tab = f.tab;
  const a = await fileBuffer(left), b = await fileBuffer(right);
  assertUnchanged(f, tab);
  const buffers = await open([{ buffer: a }, { buffer: b }]);
  if (readOnly) for (const buf of buffers) buf.readOnly = true;
  return buffers;
}

function dispose(s: Session) {
  if (s.closed) return;
  s.closed = true;
  s.projection = null; s.pairs = [];
  clearTimeout(s.timer);
  for (const j of s.jobs) j.cancel?.();
  s.anchor?.marker.release();
  s.jobs = [];
  for (const b of s.buffers) watches.get(b)?.delete(s);
  for (const w of s.windows) panes.delete(w);
}
function notice(s: Session, message: string) {
  if (frame() === s.frame && s.frame.tab === s.tab) Ed.message(message);
}
async function refresh(s: Session) {
  if (s.tab && !checkIntact(s)) return;
  const generation = ++s.generation;
  s.pending = true; s.error = undefined;
  const conflict = s.conflict, middle = s.buffers[1];
  try {
    if (conflict && middle.ver !== conflict.version) {
      if (middle.rope.length > MAX_CONFLICT) fail('Conflict text exceeds the comparison size limit');
      const parsed = parseConflicts(middle.text);
      Ed.tabs.updateGenerated(s.buffers[0], parsed.ours);
      if (s.tab && !checkIntact(s)) return;
      Ed.tabs.updateGenerated(s.buffers[2], parsed.theirs);
      conflict.version = middle.ver; conflict.ranges = parsed.conflicts;
    }
  } catch (e) {
    if (s.tab && !checkIntact(s)) return;
    s.pending = false; s.error = Ed.errorText(e); notice(s, s.error); redraw(s);
    return;
  }
  const versions = s.buffers.map(b => b.ver);
  let result: SideDiffResult[];
  try {
    const binary = s.buffers.find(b => b.fileFormat?.binary);
    if (binary) fail(`Binary file cannot be compared: ${binary.name}`);
    const units = s.buffers.reduce((n, b) => n + b.rope.length, 0);
    const tooLarge = s.buffers.find(b => b.rope.length > A.limits.chars || Ed.lineCountB(b) > A.limits.lines + 1);
    if (tooLarge) fail(`Comparison size limit exceeded: ${tooLarge.name}`);
    const opts = { ignoreWhitespace: s.ignoreWhitespace, ignoreCase: s.ignoreCase };
    if (units >= WORKER_AT) {
      if (!globalThis.EdPool?.ok) fail('Large comparisons require an available worker');
      const jobs = s.buffers.slice(1).map((right, i) => {
        const left = s.buffers[i];
        return EdPool.run('side-diff', { left: { id: left.id }, right: { id: right.id }, ...opts },
          { buffers: [left, right], affinity: left.id, priority: 'ui' }) as EdPoolPromise<SideDiffResult>;
      });
      s.jobs = jobs;
      result = await Promise.all(jobs);
    } else {
      const texts = s.buffers.map(b => validateText(b.text, b.name));
      result = texts.slice(1).map((right, i) => A.job({ left: texts[i], right, ...opts }));
    }
    if (s.closed || s.generation !== generation || s.buffers.some((b, i) => b.ver !== versions[i])) return;
    if (s.tab && !checkIntact(s)) return;
    const pairs: SideDiffSuccess[] = [];
    for (const r of result) {
      if (r.status === 'binary') return fail('Binary files or buffers cannot be compared');
      if (r.status !== 'ok') return fail(r.reason === 'size' ? 'Comparison size limit exceeded'
        : r.reason === 'line' ? `Comparison line limit exceeded (${A.limits.lineChars} UTF-16 units per line)`
        : 'Comparison is too complex (diff work limit exceeded)');
      pairs.push(r);
    }
    const projection = P.align(pairs, s.buffers.map(tail));
    s.pairs = pairs; s.projection = projection; s.versions = versions; s.jump = undefined;
    const a = s.anchor;
    if (a && a.marker.pos !== null) s.top = rowOf(projection.columns[a.column], s.buffers[a.column], a.marker.pos) - a.inset;
    s.top = clampTop(s, s.top);
    // A fresh projection follows the old window anchor rather than recentering on every edit.
    const w = s.frame.sel;
    if (s.tab && w && s.windows.includes(w)) s.manual = { window: w, point: s.frame === frame() ? w.buffer.pt : w.pt };
  } catch (e) {
    if (s.closed || s.generation !== generation) return;
    s.versions = versions; s.projection = null; s.pairs = [];
    s.error = Ed.errorText(e);
    notice(s, s.error);
  } finally {
    if (s.generation === generation) {
      s.pending = false; s.jobs = [];
      redraw(s);
    }
  }
}
function redraw(s: Session) {
  const f = E.frames.find(f => f === s.frame);
  if (f) f._rkey = undefined;
  Ed.scheduleRender();
}
function queue(s: Session) {
  s.generation++;
  for (const job of s.jobs) job.cancel?.();
  s.jobs = [];
  s.pending = true; s.error = undefined;
  clearTimeout(s.timer);
  s.timer = setTimeout(() => { s.timer = undefined; void refresh(s); }, DEBOUNCE);
  redraw(s);
}
const edited = Ed.hooks.edited;
Ed.hooks.edited = (b, entry, batch) => {
  edited?.(b, entry, batch);
  watches.get(b)?.forEach(s => { if (!s.conflict || s.buffers[1] === b) queue(s); });
};
D('%diff-validate-panes', '', 'Invalidate comparisons whose pane identity or role changed.', () => {
  for (const f of [E.implicit, ...E.frames]) for (const tab of f.tabs) {
    const s = tabs.get(tab);
    if (s) checkIntact(s);
  }
  return false;
});
for (const hook of ['window-configuration-change-hook', 'buffer-list-update-hook']) L.addHook(hook, intern('%diff-validate-panes'));
Ed.onFrameEvent(({ type, frame: f }) => {
  if (type === 'blur' && f && !E.frames.includes(f)) for (const tab of f.tabs) {
    const session = tabs.get(tab);
    if (session) dispose(session);
  }
});

async function open(inputs: SideDiffInput[], options: SideDiffOpenOptions = {}, conflict?: Session['conflict']) {
  const f = frame(), tab = f.tab;
  const focus = options.focus ?? 0;
  if ((inputs.length !== 2 && inputs.length !== 3) || !Number.isInteger(focus) || focus < 0 || focus >= inputs.length) return fail('Expected two or three comparison panes');
  Ed.tabs.requireIdle(f);
  requireSingleCursor(f.sel);
  // Only an issued file comparison binds a live buffer to a particular file.
  // Its row and stream authorize publication, not later edits in the comparison.
  const roles: Session['roles'] = options.owner ? { snapshots: [], working: [] } : undefined;
  for (const input of inputs) {
    if ('buffer' in input) {
      const { buffer } = input;
      if (!Ed.bufferLive(buffer)) fail('Cannot compare a killed buffer');
      roles?.working.push({ buffer, id: buffer.id, file: buffer.file });
    }
    if ('text' in input) validateText(input.text, input.name);
  }
  const releases: ((failed: boolean) => void)[] = [];
  const buffers = inputs.map(input => {
    if ('buffer' in input) return input.buffer;
    const { buffer: b, release } = Ed.tabs.newGenerated(`*${input.name}*`, input.text, !!roles);
    releases.push(release);
    if (roles) roles.snapshots.push(b); else b.readOnly = true;
    return b;
  });
  const windows = buffers.map(b => new Ed.Window(b));
  const s: Session = { frame: f, tab: null, windows, buffers, roles, conflict, pairs: [], projection: null,
    versions: [], top: 0, rows: 20, jobs: [], generation: 0, pending: false, closed: false,
    ignoreWhitespace: L.truthy(L.get('diff-ignore-whitespace')), ignoreCase: L.truthy(L.get('diff-ignore-case')) };
  try {
    if (new Set(buffers).size !== buffers.length) fail('Choose different buffers to compare');
    checkRoles(s);
    // No tab is created until the first result is valid. A concurrent edit can invalidate that result.
    await refresh(s);
    const inOwner = <T>(run: () => T) => options.owner ? Ed.withCommandFrame(options.owner, run) : run();
    const check = () => {
      assertUnchanged(f, tab);
      requireSingleCursor(f.sel);
      if (!buffers.every(b => E.buffers.includes(b))) fail('Cannot compare a killed buffer');
      if (s.error || !s.projection || !fresh(s)) fail(s.error || 'A buffer changed while opening the comparison');
      checkRoles(s);
      options.validate?.(); // The caller's source/selection must still authorize this tab.
    };
    const { verifySource } = options;
    if (verifySource) {
      await inOwner(() => {
        check();
        return verifySource();
      });
    }
    return inOwner(() => {
      check(); // The repository check can itself suspend; recheck all local guards.
      for (const [i, b] of buffers.entries()) {
        panes.set(windows[i], { session: s, column: i });
        let seen = watches.get(b);
        if (!seen) watches.set(b, seen = new Set());
        seen.add(s);
      }
      s.tab = Ed.tabs.openTransient(windows, focus, inputs.length === 3 ? 'Merge' : 'Diff', () => {
        tabs.delete(s.tab!);
        dispose(s);
      });
      tabs.set(s.tab, s);
      Ed.message(s.projection!.hunks.length ? 'Diff: ]c / [c change · C-c C-q close' : 'No differences');
      return buffers;
    });
  } catch (e) { dispose(s); throw e; }
  finally { for (const release of releases) release(!s.tab); }
}
// Conflict parsing is purely text-based: ours and theirs retain every edit outside a marker
// block, and each replacement records the offsets of that entire block in the live result.
const marker = /^([<|=>+%\\-])\1{6,}(?:[ \t][^\r\n]*)?\r?\n?$/;
const jjLabel = /^[<]{7,} conflict \d+ of \d+\r?\n?$/;
const noEnding = / \(no terminating newline\)\r?\n?$/;
const trimEnding = (s: string, mark: string) => noEnding.test(mark) ? s.replace(/\r?\n$/, '') : s;
function parseConflicts(text: string): { conflicts: SideDiffConflict[]; ours: string; theirs: string } {
  const conflicts: SideDiffConflict[] = [], left: string[] = [], right: string[] = [];
  let start = 0, at = 0, copied = 0;
  const readLine = () => { start = at; const next = text.indexOf('\n', at); at = next < 0 ? text.length : next + 1; return text.slice(start, at); };
  const delim = (line: string) => marker.exec(line)?.[1];
  const widthOf = (line: string) => { let i = 1; while (line[i] === line[0]) i++; return i; };
  const broken = () => fail('Unsupported or incomplete text conflict markers (expected two sides)');
  while (at < text.length) {
    const opening = readLine();
    if (delim(opening) !== '<') continue;
    const block = start, width = widthOf(opening), kind = (line: string) => delim(line) && widthOf(line) === width ? line[0] : undefined;
    let ours = '', theirs = '', ended = false;
    if (jjLabel.test(opening)) {
      let section = '', content = '', label = '', sawDeltaLabel = false;
      const sides: string[] = [];
      const finish = () => { if (section === '+' || section === '%') sides.push(trimEnding(content, label)); content = ''; };
      while (at < text.length) {
        const line = readLine(), mark = kind(line);
        if (mark === '>') { finish(); ended = true; break; }
        if (mark === '<') return broken();
        if (mark === '+' || mark === '-' || mark === '%') {
          finish(); section = mark; label = line; sawDeltaLabel = false;
        } else if (mark === '\\' && section === '%' && !content && !sawDeltaLabel) {
          label = line; sawDeltaLabel = true;
        } else if (section === '%') {
          if (line[0] !== '+' && line[0] !== '-' && line[0] !== ' ') return broken();
          if (line[0] !== '-') content += line.slice(1);
        } else if (section) content += line;
        else return broken();
      }
      if (sides.length !== 2) return broken();
      [ours, theirs] = sides;
    } else {
      let section: 'ours' | 'base' | 'theirs' = 'ours';
      while (at < text.length) {
        const line = readLine(), mark = kind(line);
        if (mark === '>') {
          if (section !== 'theirs') return broken();
          ours = trimEnding(ours, opening); theirs = trimEnding(theirs, line);
          ended = true; break;
        }
        if (mark === '<' || (mark === '|' && section !== 'ours') || (mark === '=' && section === 'theirs')) return broken();
        if (mark === '|') section = 'base';
        else if (mark === '=') section = 'theirs';
        else if (section === 'ours') ours += line;
        else if (section === 'theirs') theirs += line;
      }
    }
    if (!ended) return broken();
    conflicts.push({ start: block, end: at, ours, theirs });
    const context = text.slice(copied, block);
    left.push(context, ours); right.push(context, theirs); copied = at;
  }
  const tail = text.slice(copied);
  left.push(tail); right.push(tail);
  return { conflicts, ours: left.join(''), theirs: right.join('') };
}

const MAX_CONFLICT = 4 << 20;
function openConflict(b: EdBuffer, label: string, options?: Omit<SideDiffOpenOptions, 'focus'>) {
  if (b.rope.length > MAX_CONFLICT) return fail('Conflict text exceeds the comparison size limit');
  const parsed = parseConflicts(b.text);
  if (!parsed.conflicts.length) return fail('No two-sided text conflict markers in the working buffer');
  return open([{ name: `${label} (ours)`, text: parsed.ours }, { buffer: b },
    { name: `${label} (theirs)`, text: parsed.theirs }], { ...options, focus: 1 }, { version: b.ver, ranges: parsed.conflicts });
}

function lineRange(b: EdBuffer, from: number, to: number): [number, number] { return [start(b, from), start(b, to)]; }
function rowRange(c: SideDiffColumn, b: EdBuffer, from: number, to: number): [number, number] {
  return [posAt(c, b, from), posAt(c, b, to)];
}
function overlaps(lo: number, hi: number, a: number, z: number) { return a === z ? lo <= a && a < hi : lo < z && a < hi; }
function selection(b: EdBuffer): [number, number] | null {
  if (b.visual) { const [lo, hi] = EvilCore.visualBounds(b); return lo < hi ? [lo, hi] : null; }
  if (!b.markActive || b.mark === null || b.mark === b.pt) return null;
  return [Math.min(b.mark, b.pt), Math.max(b.mark, b.pt)];
}
function conflictRows(s: Session, p: SideDiffAlignment) {
  const b = s.buffers[1], c = p.columns[1];
  const changes: { from: number; to: number; conflict: SideDiffConflict }[] = [];
  for (const conflict of s.conflict!.ranges) {
    changes.push({ from: rowOf(c, b, conflict.start), to: rowOf(c, b, conflict.end - 1) + 1, conflict });
  }
  return changes;
}
/* The changes of the selected pane, in order, and the row point is on: the row of the change point was moved to,
   while point stays there. */
function changesHere() {
  const { session: s, column: i, window: w, buffer: b } = current(), p = ready(s);
  const changes = s.conflict ? conflictRows(s, p) : p.hunks;
  const j = s.jump;
  return { s, p, i, w, b, changes, row: j?.window === w && j.point === b.pt ? j.row : rowOf(p.columns[i], b, b.pt) };
}
/* File buffers keep the destination's format. Uniform CRLF lives as LF in the rope;
   for mixed endings, keep the replaced lines' terminators and inherit a neighbour for additions. */
function fileMergeText(b: EdBuffer, at: number, end: number, text: string) {
  const format = b.fileFormat;
  if (!format) return text;
  if (format.encoding === 'latin-1' && /[^\u0000-\u00ff]/.test(text))
    return fail('This hunk contains characters that cannot be saved as Latin-1');
  if (format.eol === 'crlf') return text.replace(/\r\n/g, '\n');
  if (!text.includes('\n')) return text;
  const t = b.rope, before = at ? t.lastIndexOf('\n', at - 1) : -1;
  const after = t.indexOf('\n', end);
  let old = at, crlf = (after >= 0 ? t.charCodeAt(after - 1) : before >= 0 ? t.charCodeAt(before - 1) : 0) === 13;
  return text.replace(/\r?\n/g, () => {
    if (old < end) {
      const next = t.indexOf('\n', old);
      if (next >= 0 && next < end) { crlf = t.charCodeAt(next - 1) === 13; old = next + 1; }
      else old = end;
    }
    return crlf ? '\r\n' : '\n';
  });
}
function apply(s: Session, target: number, ops: EdEditOp[]) {
  if (!checkIntact(s)) return fail(invalid);
  if (!ops.length) return 0;
  const b = s.buffers[target];
  if (s.roles?.snapshots.includes(b)) return signal('buffer-read-only', b);
  requireSingleCursor(s.windows[target]);
  for (const op of ops) op[2] = fileMergeText(b, op[0], op[0] + Number(op[1]), op[2]);
  if (ops.length > 3072 || ops.reduce((n, op) => n + Number(op[1]) + op[2].length, 0) > 3 * 1024 * 1024)
    return fail('Selected changes exceed the undo limit; merge smaller hunks');
  Ed.checkRO(b);
  // Descending disjoint ranges keep coordinates valid, as one normal undo transaction.
  Ed.applyBackgroundEdits(b, ops.reverse());
  b.pt = Math.min(b.pt, b.rope.length);
  s.windows[target].pt = Math.min(s.windows[target].pt, b.rope.length);
  if (E.current.visual) EvilCore.setState(E.current, 'normal');
  else E.current.markActive = false;
  s.jump = undefined;
  return ops.length;
}
function choose(which: 'ours' | 'theirs' | 'both') {
  const { session: s, column: i, window: w, buffer: b } = current(), p = ready(s);
  if (!s.conflict) return fail('Not a conflict comparison');
  const c = p.columns[i], region = selection(b);
  const j = s.jump, row = j?.window === w && j.point === b.pt ? j.row : rowOf(c, b, b.pt);
  const changes = conflictRows(s, p);
  const hits = region ? changes.filter(h => overlaps(...region, ...rowRange(c, b, h.from, h.to)))
    : [changes.find(h => h.from <= row && row < h.to) ?? changes.find(h => { const [a, z] = rowRange(c, b, h.from, h.to); return a === z && a === b.pt; })].filter(h => h !== undefined);
  return apply(s, 1, hits.map(({ conflict: h }) => [h.start, h.end - h.start,
    which === 'both' ? h.ours + (h.ours && h.theirs && !h.ours.endsWith('\n') ? '\n' : '') + h.theirs : h[which]]));
}
function merge(push: boolean) {
  const { session: s, column: i, window: w, buffer: b } = current(), p = ready(s);
  if (s.buffers.length === 3) return fail('Not a two-pane comparison');
  const other = s.buffers[1 - i], c = p.columns[i], j = s.jump;
  const region = selection(b), row = j?.window === w && j.point === b.pt ? j.row : rowOf(c, b, b.pt);
  const pair = s.pairs[0];
  const changes = pair.hunks.map((h, n) => ({ ...h, rows: p.hunks[n],
    left: lineRange(s.buffers[0], h.leftFrom, h.leftTo), right: lineRange(s.buffers[1], h.rightFrom, h.rightTo) }));
  const here = i === 0 ? 'left' : 'right', there = i === 0 ? 'right' : 'left';
  const hits = region ? changes.filter(h => overlaps(...region, ...h[here]))
    : [changes.find(h => h.rows && h.rows.from <= row && row < h.rows.to)
      ?? changes.find(h => h[here][0] === h[here][1] && h[here][0] === b.pt)].filter(h => h !== undefined);
  return apply(s, push ? 1 - i : i, hits.map(h => {
    const [a, z] = push ? h[there] : h[here], [x, y] = push ? h[here] : h[there];
    return [a, z - a, (push ? b : other).rope.slice(x, y)];
  }));
}

/* The commands, prompts and messages are Scheme's (scm/worktree-history.scm). Each change is chosen and applied
   in one call, against the texts the comparison was computed from. */
D('%diff-open-files', 'LEFT RIGHT', 'Compare the files LEFT and RIGHT side by side in their own tab; LEFT may be a live buffer.', async ([a, b]: SchemeValue[]) => {
  if (a instanceof Ed.Buffer && typeof b === 'string') {
    // The buffer of the selected window only, as :diffsplit compares; it must still be there after the read.
    const f = frame(), tab = f.tab, w = E.sel;
    if (!w || w.buffer !== a || E.current !== a || !Ed.bufferLive(a)) return fail('Compare the buffer of the selected window');
    const other = await fileBuffer(b);
    assertUnchanged(f, tab);
    if (E.sel !== w || w.buffer !== a || !Ed.bufferLive(a)) return fail('Window changed while opening the comparison');
    await open([{ buffer: a }, { buffer: other }]);
    return false;
  }
  if (typeof a !== 'string' || typeof b !== 'string') return signal('wrong-type-argument', 'expected two file names', [a, b]);
  await openFiles(a, b);
  return false;
});
D('%diff-open-buffers', 'LEFT RIGHT', 'Compare the live buffers LEFT and RIGHT in their own tab.', async ([a, b]: SchemeValue[]) => {
  await open([{ buffer: Ed.toBuffer(a) }, { buffer: Ed.toBuffer(b) }]);
  return false;
});
D('%diff-buffer-with-file', 'BUFFER', 'Compare BUFFER with a read-only snapshot of its file on disk.', async ([arg]: SchemeValue[]) => {
  const b = Ed.toBuffer(arg);
  if (!b.file) return fail('Buffer is not visiting a file');
  const f = frame(), tab = f.tab;
  let text: string | null;
  if (b.shared) {
    const reply = await Ed.sync.call({ cmd: 'fs-diff-text', args: [{ path: String(b.id) }] });
    if (reply.error) return fail(reply.error.report);
    if (typeof reply.value !== 'string') return fail('Daemon did not return a disk snapshot');
    text = reply.value;
  } else {
    const disk = readLocal(b.file, MAX_BYTES, 'snapshot');
    text = typeof disk === 'string' ? disk : disk?.text ?? null;
  }
  assertUnchanged(f, tab);
  if (text === null) return fail(`File does not exist: ${b.file}`);
  await open([{ name: `${b.name} on disk`, text }, { buffer: b }], { focus: 1 });
  return false;
});
/* The last answer of %diff-changes-near: %diff-goto-change! takes an index only with its token, for the same pane
   and alignment. */
let near: { token: number; session: Session; projection: SideDiffAlignment; window: EdWindow; column: number } | null = null, nearTokens = 0;
D('%diff-changes-near', '', 'In the selected pane: #(COUNT NEXT PREVIOUS TOKEN), the number of changes, the indices of the first after and the last before point’s row or #f, and the token %diff-goto-change! takes.', () => {
  const { s, p, i, w, changes, row } = changesHere();
  const next = changes.findIndex(h => h.from > row), previous = changes.findLastIndex(h => h.from < row);
  near = { token: ++nearTokens, session: s, projection: p, window: w, column: i };
  return [changes.length, next < 0 ? false : next, previous < 0 ? false : previous, near.token];
});
D('%diff-goto-change!', 'INDEX TOKEN', 'Move point in the selected pane to the start of change INDEX, as %diff-changes-near answered with TOKEN.', ([index, token]: SchemeValue[]) => {
  const { s, p, i, w, b, changes } = changesHere();
  if (!near || near.token !== token || near.session !== s || near.projection !== p || near.window !== w || near.column !== i)
    return signal('user-error', 'Comparison changed; find the change again');
  if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) >= changes.length)
    return signal('args-out-of-range', 'no such change', index);
  const h = changes[index as number];
  b.pt = posAt(p.columns[i], b, h.from);
  Ed.hooks.clampPoint?.(b);
  s.jump = { window: w, point: b.pt, row: h.from };
  s.manual = undefined;
  return false;
});
D('%diff-pane', '', 'The selected comparison pane, when its comparison is ready: #(COLUMN PANES).', () => {
  const { session: s, column } = current();
  ready(s);
  return [column, s.buffers.length];
});
D('%diff-merge!', 'PUSH', 'Take the other pane’s changes at point or in the region, or with PUSH give this pane’s; the number merged.',
  ([push]: SchemeValue[]) => merge(L.truthy(push)));
D('%diff-choose!', 'SIDE', 'Resolve the conflicts at point or in the region with ours, theirs or both; the number merged.', ([side]: SchemeValue[]) => {
  const which = side === intern('ours') ? 'ours' : side === intern('theirs') ? 'theirs' : side === intern('both') ? 'both' : null;
  return which ? choose(which) : signal('wrong-type-argument', 'expected ours, theirs or both', side);
});
D('%diff-close!', '', 'Close the selected comparison tab, restoring its previous layout; #f when the selected tab is not one.', () => {
  const f = frame();
  if (!tabs.has(f.tab)) return false;
  Ed.tabs.close(f.tabIndex);
  return true;
});
L.defvar('diff-ignore-whitespace', false, 'Ignore whitespace in new side-by-side comparisons.');
L.defvar('diff-ignore-case', false, 'Ignore case in new side-by-side comparisons.');
D('%diff-toggle-ignore!', 'WHAT', 'Toggle ignoring whitespace or case in this comparison; whether it is now ignored.', ([what]: SchemeValue[]) => {
  const flag = what === intern('whitespace') ? 'ignoreWhitespace' : what === intern('case') ? 'ignoreCase' : null;
  if (!flag) return signal('wrong-type-argument', 'expected whitespace or case', what);
  const { session: s } = current();
  s[flag] = !s[flag]; queue(s);
  return s[flag];
});
D('diff-start', 'LEFT RIGHT', 'Compare buffers or buffer names LEFT and RIGHT; returns the two buffers.', async ([left, right]: SchemeValue[]) =>
  L.listOf(await open([{ buffer: Ed.toBuffer(left) }, { buffer: Ed.toBuffer(right) }])));
D('diff-changes', '', 'List current changes as hunks, each a list of (START END) positions in pane order; positions are one-based, end-exclusive.', () => {
  const { session: s } = current(), p = ready(s);
  if (s.buffers.length === 2) return L.listOf(s.pairs[0].hunks.map(h => L.listOf([
    L.listOf(lineRange(s.buffers[0], h.leftFrom, h.leftTo).map(n => n + 1)),
    L.listOf(lineRange(s.buffers[1], h.rightFrom, h.rightTo).map(n => n + 1)),
  ])));
  return L.listOf(p.hunks.map(h => L.listOf(p.columns.map((c, i) => L.listOf(rowRange(c, s.buffers[i], h.from, h.to).map(n => n + 1))))));
});
Ed.host.page.addStyle('edwin-side-diff', `
.edwin-frame .text.diff-pane { overflow-wrap: normal; }
.edwin-frame .text.diff-pane .ln { min-height: 1.5em; }
.edwin-frame .win .text.diff-pane .ln.diff-add { background: rgb(72 149 81 / 0.25); }
.edwin-frame .win .text.diff-pane .ln.diff-remove { background: rgb(201 81 85 / 0.25); }
.edwin-frame .win .text.diff-pane .ln.diff-change { background: rgb(166 123 35 / 0.25); }
.edwin-frame .win .text.diff-pane .ln.diff-gap { background: rgb(136 136 136 / 0.18); color: var(--dim, #888888); }
.edwin-frame .text.diff-pane .diff-word:not(.rg):not(.cur) { background: rgb(181 128 25 / 0.5); }
.edwin-frame .win:has(.diff-pane) .modeline { flex-wrap: nowrap; overflow: hidden; }
`);
globalThis.EdSideDiff = { open, openConflict, openFiles, readLocal, prepare, viewport, scroll, active: w => !!pane(w),
  windowRebound(w) {
    const p = panes.get(w);
    if (p) invalidate(p.session);
  },
  keys: b => {
    if (E.mini || E.sel?.buffer !== b) return null;
    if (!pane(E.sel)) return tabs.has(frame().tab) ? keymap('side-diff-closed-map') : null;
    const state = EvilCore.stateOf(b);
    return keymap(state === 'normal' || state === 'motion' || state === 'visual' ? 'side-diff-normal-map' : 'side-diff-map');
  } };
})();
