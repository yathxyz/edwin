/* Mesh session UI: both attached and standalone frames use the same commands and metadata. */
globalThis.Ed.installAgentSessions = function (steer: boolean) {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E, H = Ed.hooks;
const { CMD, signal, intern } = L;
/* Presentation commands run in the frame that owns the view: host pages pass a buffer id and a zero-based position,
   the Scheme commands take the buffer and a one-based position, and the page gets the presentation back. */
const presentationCommands: Record<string, true> = {
  'agent-session-toggle-fold': true, 'agent-session-open-folds': true, 'agent-session-close-folds': true,
  'agent-session-next-prompt': true, 'agent-session-previous-prompt': true,
};
const listeners = new WeakMap<EdBuffer, Set<(state: EdAgentSessionState) => void>>();
const revisions = new WeakMap<EdBuffer, string>();
function state(b: EdBuffer): EdAgentSessionState {
  const value = b.meta?.locals?.agentState;
  if (!value || typeof value !== 'object') return signal('user-error', 'No agent session state in this buffer') as never;
  return value as EdAgentSessionState;
}
function onChange(b: EdBuffer, fn: (value: EdAgentSessionState) => void): () => void {
  const current = state(b);
  let list = listeners.get(b); if (!list) listeners.set(b, list = new Set());
  list.add(fn);
  try { fn(current); } catch (e) { list.delete(fn); throw e; }
  return () => { list!.delete(fn); };
}
function requireConnection() {
  if (H.localAgentSessions) return;
  if (!Ed.sync?.started)
    return signal('user-error', 'Configure agentHub in edit.json to use agent sessions');
  if (Ed.sync.state !== 'online') return signal('user-error', 'Agent sessions need the edwind connection; reconnect to continue.');
}
async function rpc(cmd: string, args: unknown[] = []): Promise<unknown> {
  // The list is this frame's: a page gets its buffer id, shown with Ed.agentSessions.show.
  if (cmd === 'agent-sessions') return (await openList(false)).id;
  if (cmd === 'agent-sessions-toggle-exited') {
    if (!list) return signal('user-error', 'Open the agent session list first');
    await L.call(cmd, [list.buffer]); return list.buffer.id;
  }
  if (Object.hasOwn(presentationCommands, cmd)) {
    const [id, pos] = args, b = id === undefined ? E.current : E.buffers.find(b => b.id === id);
    if (!b) return signal('user-error', 'Open the transcript buffer before calling its presentation commands');
    if (pos !== undefined && (typeof pos !== 'number' || !Number.isInteger(pos) || pos < 0 || pos > b.rope.length))
      return signal('user-error', 'Transcript position must be a zero-based buffer offset');
    await L.call(cmd, pos === undefined ? [b] : [b, pos + 1]);
    return { bufferId: b.id, point: b.pt, folds: (b.folds || []).map(f => ({ s: f.s, e: f.e })) };
  }
  return ask(cmd, args);
}
/* What pages and the other agent commands may ask of the owner. A message or a fork goes out only from the window it is
   written in, so only that has CALL itself (agent-tree.ts). */
async function ask(cmd: string, args: unknown[] = []): Promise<unknown> {
  if (cmd === 'agent-message' || cmd === 'agent-fork') return signal('user-error', `${cmd} is sent only from the window the message is written in`);
  return call(cmd, args);
}
/* The daemon's commands, or the in-process owner's. */
async function call(cmd: string, args: unknown[] = []): Promise<unknown> {
  requireConnection();
  if (H.localAgentSessions) {
    try { return await H.localAgentSessions.call(cmd, args); }
    catch (e) { return signal('user-error', e instanceof Error ? e.message : 'Agent hub operation failed'); }
  }
  const r = await Ed.sync.call({ cmd, args });
  if (r.error) {
    if (!steer && cmd === 'agent-prompt-send' && r.error.condition === 'bad_request')
      return signal('user-error', 'This edwind’s agent hub is read-only; prompt delivery needs steering enabled by the daemon administrator.');
    if ((cmd.startsWith('agent-prompt-') || cmd === 'agent-session-recall')
      && r.error.condition === 'bad_request' && r.error.report?.startsWith('unknown server command'))
      return signal('user-error', 'This edwind does not expose that prompt operation. Check its version and whether the agent draft store opened at startup.');
    return signal('user-error', r.error.report || r.error.condition);
  }
  return r.value;
}
async function show(id: string): Promise<EdBuffer> {
  const b = id === LIST_ID ? (list && E.buffers.includes(list.buffer) ? list.buffer : await openList(false))
    : H.localAgentSessions ? await H.localAgentSessions.open(id) : (await Ed.sync.open(id))!;
  Ed.setWindowBuffer(b); E.current = b; Ed.scheduleRender(); return b;
}
async function open(sid: string, epoch?: number): Promise<EdBuffer> { return show(await call('agent-session-open', epoch === undefined ? [sid] : [sid, epoch]) as string); }

/* ---------- the session list for scm/agent-sessions.scm ----------
   The daemon, or the in-process owner, publishes the sessions as bounded data in a hidden buffer. This runtime
   lays them out in its own *Agent Sessions* buffer: Scheme gives each row's group, order and cells, and is asked
   again only for a row whose data changed, or for all once its procedure, the columns or the groups change.
   Scheme reads shown rows as records whose ROW handle is bound to this frame, the list and the incarnation shown. */
const LIST_ID = 'name:*Agent Sessions*', DATA_ID = 'name: *Agent Session Rows*', PAGE = 64, MAX_ROWS = 2048;
// The owner holds at most 1024 sessions and 1024 observed rows and refuses more, so MAX_ROWS never cuts its list;
// it bounds what any rows buffer can hand the layout.
type Wire = Record<string, unknown>;
interface Row { key: string; sid?: string; observedId?: string; epoch?: number; parent?: string; record: SchemeValue[]; data: string; agent?: string; work: Work }
/* A piece of a line: its text and face, or the field that paints it (motion.ts). */
interface Styled { text: string; face: string; field?: SchemeValue }
interface Laid { data: string; depth: number; group: number; order: number; id: string; cells: Styled[]; widths: number[] }
interface Entry { row: Row; laid: Laid; below: Entry[] }
interface Shown { row: Row; line: number }
interface List {
  buffer: EdBuffer; data: EdBuffer | null; status: string; rows: Row[]; forest: Entry[]; shown: Shown[]; groupLines: SchemeValue[];
  expanded: boolean; cache: Map<string, Laid>; layout: SchemeValue; shape: string;
}
interface Handle { frame: object; buffer: EdBuffer; key?: string; epoch?: number; __print(): string }
let list: List | null = null;
const HUB_ONLY = 'The hub does not run this session; P sends it a message';
const lists = new WeakSet<object>(), rows = new WeakSet<object>();
const object = (x: unknown): x is Wire => !!x && typeof x === 'object' && !Array.isArray(x);
const label = (x: unknown) => Ed.display.cut(String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' '), 256);
const here = () => E.frame ?? E.implicit;
const frameLive = (f: object) => f === E.implicit || E.frames.includes(f as EdFrame);
const count = (x: unknown) => (Number.isInteger(x) && (x as number) >= 0 ? x as number : signal('wrong-type-argument', 'Expected a non-negative integer', x as SchemeValue) as never);
// One line at most CAP columns wide, cut with an ellipsis.
const cell = (value: string, cap: number) => Ed.display.clip(label(value).replace(/\s+/g, ' ').trim(), cap);
function rowsOf(value: Wire, before: Row[]): Row[] {
  const known = new Map(before.map(r => [r.key, r.work]));
  return (Array.isArray(value.rows) ? value.rows.slice(0, MAX_ROWS) : []).filter(r => object(r) && (typeof r.sid === 'string' || typeof r.observedId === 'string')).map((r: Wire) => {
    const sid = typeof r.sid === 'string' ? r.sid : undefined, observedId = sid === undefined ? r.observedId as string : undefined;
    const record = [label(sid ?? observedId), sid === undefined, label(r.state), label(r.harness), label(r.model), label(r.host),
      label(r.project), label(r.activity), r.waiting === true, r.exited === true, Number.isSafeInteger(r.updated) ? r.updated as number : 0,
      label(r.name), label(r.type), label(r.task)];
    const key = sid === undefined ? 'o:' + observedId : 's:' + sid;
    return { agent: observedId ?? (typeof r.observed === 'string' ? r.observed : undefined), work: workOf(r, known.get(key)),
      parent: typeof r.parent === 'string' ? r.parent : undefined, key, sid, observedId, epoch: typeof r.epoch === 'number' ? r.epoch : undefined, record, data: JSON.stringify(record) };
  });
}
/* ---------- what the agents are doing, for the signs of scm/agent-signs.scm ----------
   A row brings the agent's last events and its state from the hub. They are no part of the row's record, so its cells
   are not laid out again for them; whoever shows them asks for the work and reads it anew each time. Times are beats
   (motion-beat). A hub's clock may be ahead, and its word takes a while: a newest event from the future, or of the last
   three seconds, is taken to have come when it was first seen here, so that it is not half over when it is shown. */
interface Work { state: string; since: number; events: { at: number; kind: string }[]; newest: number; ahead: number }
const BEAT = 1000 / 12, FADE = 24;
const beatOf = (w: Work, at: number) => Math.floor((at - w.ahead) / BEAT);
/* By the hub's word for its state; without one, by the state the list shows. */
const STANDS: Record<string, string> = { needs_you: 'ask', stalled: 'fail', queued: 'wait', waiting: 'wait', turn_ended: 'done', unsaid: 'done', done: 'done',
  waiting_permission: 'ask', waiting_input: 'ask', background: 'wait', background_agents: 'wait', error: 'fail' };
function workOf(r: Wire, before: Work | undefined): Work {
  const time = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
  const events = (Array.isArray(r.events) ? r.events.slice(-32) : []).filter(e => Array.isArray(e) && time(e[0]) && typeof e[1] === 'string')
    .map(e => ({ at: e[0] as number, kind: label(e[1]) })).sort((a, b) => a.at - b.at);
  const newest = events.at(-1)?.at ?? 0, early = newest - Date.now(), ahead = before && before.newest === newest ? before.ahead : early > -3000 ? early : 0;
  const said = typeof r.status === 'string', word = said ? r.status as string : r.waiting === true ? 'needs_you' : r.state === 'running' ? 'working' : String(r.state);
  let state = Object.hasOwn(STANDS, word) ? STANDS[word] : 'idle', since = time(r.since) ? r.since : newest;
  if (word === 'working') {
    const call = events.findLast(e => e.kind.startsWith('tool_'));
    if (call?.kind === 'tool_start') { state = 'run'; since = call.at; } else { state = 'think'; since = newest || since; }
  }
  return { state, since, events, newest, ahead };
}
const NO_WORK: Work = { state: 'idle', since: 0, events: [], newest: 0, ahead: 0 };
class AgentWork { readonly key: string; constructor(key: string) { this.key = key; } __print() { return '#<agent-work>'; } }
function work(x: SchemeValue): Work {
  const w = x as unknown;
  if (!(w instanceof AgentWork)) return L.signal('wrong-type-argument', 'Expected the work of an agent', x) as never;
  return list?.rows.find(r => r.key === w.key)?.work ?? NO_WORK;
}
L.D('agent-work', 'AGENT', 'What AGENT is doing, for work-state, work-since, work-output and work-log, or #f when the session list does not have it. AGENT is an agent, a row of the list, or the vector agent-sessions-row-layout takes. It goes on as the agent does, and is at rest once the agent is no longer listed.', ([x]: SchemeValue[]) => {
  const key = Array.isArray(x) ? (x[1] ? 'o:' : 's:') + x[0] : rows.has(x as object) ? (x as unknown as Handle).key : undefined;
  const agent = key === undefined ? Ed.agentOf!(x) : undefined;
  const row = list?.rows.find(r => agent ? r.agent === agent.id && !agent.agent : r.key === key);
  return row ? new AgentWork(row.key) as unknown as SchemeValue : false;
});
L.D('work-state', 'WORK', 'think, run (a call is under way), ask (waits for you), wait (for other work, or in a queue), fail, done or idle.', ([x]: SchemeValue[]) => intern(work(x).state));
L.D('work-since', 'WORK', 'The beat since when the state of WORK is what it is.', ([x]: SchemeValue[]) => { const w = work(x); return beatOf(w, w.since); });
L.D('work-log', 'WORK', 'The last events of WORK, at most 32, as (BEAT . KIND), the newest first. KIND is prompt, tool_start, tool_end, tool_fail, permission, question, turn_end, subagent_start or subagent_end.', ([x]: SchemeValue[]) => {
  const w = work(x); return L.listOf(w.events.toReversed().map(e => new L.Pair(beatOf(w, e.at), intern(e.kind))));
});
L.D('work-output', 'WORK BEAT', 'How much came of WORK about BEAT, from 0, nothing, to 1. An event counts from when it came and fades over two seconds.', ([x, b]: SchemeValue[]) => {
  const w = work(x), beat = L.S.num(b, 'work-output'); let sum = 0;
  for (const e of w.events) { const age = beat - beatOf(w, e.at); if (age >= 0 && age < FADE) sum += 0.7 * (1 - age / FADE); }
  return Math.min(1, sum);
});

/* Text from Scheme, plain, as (TEXT . FACE), FACE a symbol naming a face, or as (TEXT . FIELD), FIELD a procedure that
   paints it (motion-put!), such as the signs of scm/agent-signs.scm give: ("·" . FIELD) is a cell of a row that moves.
   TEXT is what is there without motion's paint, and as wide as the sign. A row keeps its field until its data changes,
   and the field is asked again whenever the hub says something new. */
function styled(x: SchemeValue, who: string): Styled {
  if (!(x instanceof L.Pair)) return { text: L.S.str(x, who), face: '' };
  const face = x.cdr instanceof L.Sym ? x.cdr.name : '', field = face ? null : L.fnOrNull(x.cdr);
  if (field) return { text: L.S.str(x.car, who), face: '', field };
  return Ed.validTextFace(face) ? { text: L.S.str(x.car, who), face } : signal('wrong-type-argument', `${who} must give (TEXT . FACE), FACE an existing face`, x) as never;
}
/* Write LINES, each a list of styled pieces, into the frame's own buffer B; an edit by line keeps points and markers. */
function draw(b: EdBuffer, lines: Styled[][]) {
  const faces: { s: number; e: number; value: string }[] = [], motion: EdTextSpan[] = [];
  let pos = 0, text = '';
  for (const line of lines) {
    for (const p of line) {
      if (p.face && p.text) faces.push({ s: pos, e: pos + p.text.length, value: p.face });
      if (p.field !== undefined && p.text) motion.push({ s: pos, e: pos + p.text.length, value: p.field });
      text += p.text; pos += p.text.length;
    }
    text += '\n'; pos++;
  }
  if (b.text !== text) Ed.applyLineDiff(b, text, 'server');
  for (const [name, spans] of [['face', faces], ['motion', motion]] as const) if (spans.length) (b.textProperties ??= new Map()).set(name, spans); else b.textProperties?.delete(name);
  b.textFaceTick = (b.textFaceTick ?? 0) + 1;
  b.modified = false; Ed.clearUndo(b); Ed.scheduleRender();
}
function columnsOf(x: SchemeValue) {
  const columns = L.arr(x);
  if (!columns.length || columns.length > 16) return signal('user-error', 'agent-sessions-columns must name 1 to 16 columns') as never;
  return columns.map(c => c instanceof L.Pair && Number.isInteger(c.cdr) && (c.cdr as number) >= 1 && (c.cdr as number) <= 256
    ? { label: cell(L.S.str(c.car, 'agent-sessions-columns'), c.cdr as number), cap: c.cdr as number }
    : signal('wrong-type-argument', 'A column is (LABEL . WIDTH), WIDTH from 1 to 256', c));
}
function groupsOf(x: SchemeValue) {
  const groups = L.arr(x);
  if (!groups.length || groups.length > 16) return signal('user-error', 'agent-sessions-groups must name 1 to 16 groups') as never;
  return groups.map(g => g instanceof L.Pair && g.car instanceof L.Sym && (g.cdr === false || Number.isInteger(g.cdr) && (g.cdr as number) >= 0)
    ? { name: g.car, shown: g.cdr === false ? Infinity : g.cdr as number }
    : signal('wrong-type-argument', 'A group is (SYMBOL . SHOWN), SHOWN #f or a count', g));
}
function lay(row: Row, depth: number, layout: SchemeValue, columns: ReturnType<typeof columnsOf>, groups: ReturnType<typeof groupsOf>): Laid {
  const v = L.apply(layout, [[...row.record]]);
  if (!Array.isArray(v) || v.length !== 3) return signal('wrong-type-argument', 'agent-sessions-row-layout must return #(GROUP ORDER CELLS)', v) as never;
  const group = groups.findIndex(g => g.name === v[0]), order = v[1], given = Array.isArray(v[2]) ? v[2] : L.arr(v[2]);
  if (group < 0) return signal('user-error', 'agent-sessions-row-layout gave a group that agent-sessions-groups does not list', v[0]) as never;
  if (typeof order !== 'number' || !Number.isFinite(order)) return signal('wrong-type-argument', 'A row layout ORDER must be a finite real number', order) as never;
  if (given.length !== columns.length) return signal('user-error', `A row layout must give ${columns.length} cells, one per column`, v[2]) as never;
  const cells = given.map((c, k) => {
    const { text, face, field } = styled(c, 'agent-sessions-row-layout'), indent = k ? '' : '  '.repeat(Math.min(depth, 8)), room = columns[k].cap - indent.length;
    return { text: indent + (field === undefined ? cell(text, room) : Ed.display.clip(label(text), room)), face, field };
  });
  return { data: row.data, depth, group, order, id: row.record[0] as string, cells, widths: cells.map(c => Ed.display.strWidth(c.text)) };
}
/* The agents with those they started beneath them. A group and an order follow the most urgent agent below. */
function forestOf(l: List, columns: ReturnType<typeof columnsOf>, groups: ReturnType<typeof groupsOf>, layout: SchemeValue): Entry[] {
  const byKey = new Map(l.rows.map(row => [row.key, row])), below = new Map<string, Row[]>(), roots: Row[] = [];
  for (const row of l.rows) {
    let up: Row | undefined = row, hops = 0;
    while (up?.parent !== undefined && byKey.has(up.parent) && hops++ < 32) up = byKey.get(up.parent);
    // Parents that lead back to the agent itself are no order to show.
    const parent = hops > 32 ? undefined : row.parent;
    if (parent === undefined || !byKey.has(parent)) roots.push(row);
    else { const list = below.get(parent); if (list) list.push(row); else below.set(parent, [row]); }
  }
  const cache = new Map<string, Laid>();
  const build = (list: Row[], depth: number): Entry[] => list.map((row): Entry & { group: number; order: number } => {
    const old = l.cache.get(row.key), laid = old?.data === row.data && old.depth === depth ? old : lay(row, depth, layout, columns, groups);
    cache.set(row.key, laid);
    const under = build(below.get(row.key) ?? [], depth + 1) as (Entry & { group: number; order: number })[];
    const group = Math.min(laid.group, ...under.map(e => e.group));
    return { row, laid, below: under, group, order: Math.min(...[laid, ...under].filter(e => e.group === group).map(e => e.order)) };
  }).sort((a, b) => a.group - b.group || a.order - b.order || a.laid.id.localeCompare(b.laid.id));
  const forest = build(roots, 0); l.cache = cache; return forest;
}
function shownAt(l: List, line: number): Shown | undefined {
  let lo = 0, hi = l.shown.length;
  while (lo < hi) { const m = (lo + hi) >>> 1; if (l.shown[m].line < line) lo = m + 1; else hi = m; }
  return l.shown[lo]?.line === line ? l.shown[lo] : undefined;
}
function redraw(l: List) {
  const layout = L.get('agent-sessions-row-layout');
  if (layout === undefined) return signal('user-error', 'scm/agent-sessions.scm is not loaded, so the session list cannot be laid out');
  const columns = columnsOf(L.get('agent-sessions-columns')), groups = groupsOf(L.get('agent-sessions-groups'));
  const shape = JSON.stringify([columns, groups.map(g => [g.name.name, g.shown])]);
  if (layout !== l.layout || shape !== l.shape) { l.cache = new Map(); l.layout = layout; l.shape = shape; }
  const forest = l.forest = forestOf(l, columns, groups, layout) as (Entry & { group: number })[];
  // A line is an agent, or what Scheme says about those not shown.
  const visible: (Entry | { note: Styled; group: SchemeValue })[] = [];
  const say = (name: string, args: SchemeValue[]) => {
    const said = L.call(name, args);
    if (said === false) return null;
    const { text, face, field } = styled(said, name); return { text: label(text), face, field };
  };
  const add = (group: SchemeValue, note: Styled | null) => { if (note) visible.push({ note, group }); };
  const live = (e: Entry): boolean => e.row.record[9] !== true || e.below.some(live);
  const show = (e: Entry) => {
    visible.push(e);
    const kept = l.expanded ? e.below : e.below.filter(live);
    kept.forEach(show);
    if (kept.length < e.below.length) add(intern('exited'), say('agent-sessions-helpers-line', [e.below.length - kept.length, e.laid.depth + 1]));
  };
  for (let i = 0; i < forest.length;) {
    const group = forest[i].group; let j = i;
    while (j < forest.length && forest[j].group === group) j++;
    const some = l.expanded ? j - i : Math.min(j - i, groups[group].shown);
    add(groups[group].name, say('agent-sessions-group-line', [groups[group].name, some, j - i, l.expanded]));
    forest.slice(i, i + some).forEach(show); i = j;
  }
  const names = columns.map(c => ({ text: c.label, face: 'dired-dim' })), widths = names.map(c => Ed.display.strWidth(c.text)), own = widths.slice();
  for (const v of visible) if ('laid' in v) v.laid.widths.forEach((w, k) => { if (w > widths[k]) widths[k] = w; });
  const pad = (cells: Styled[], ws: number[]): Styled[] => cells.flatMap((c, k) => (k < cells.length - 1 ? [c, { text: ' '.repeat(widths[k] - ws[k] + 2), face: '' }] : [c]));
  // What Scheme puts between the heading and the rows: the sea of scm/agent-signs.scm.
  const above = L.arr(L.call('agent-sessions-above', [])).map(x => { const { text, face, field } = styled(x, 'agent-sessions-above'); return [{ text: label(text), face, field }]; });
  const lines = [[say('agent-sessions-heading', [l.status]) ?? { text: '', face: '' }], ...above, pad(names, own)];
  const shown: Shown[] = [], groupLines: SchemeValue[] = [];
  for (const v of visible) {
    if ('laid' in v) { shown.push({ row: v.row, line: lines.length + 1 }); lines.push(pad(v.laid.cells, v.laid.widths)); }
    else { groupLines.push(new L.Pair(lines.length + 1, v.group)); lines.push([v.note]); }
  }
  // Scheme places point from the line its session is now on, or #f, and the line it was on; its column stays. Every
  // target is found before the text changes; if Scheme fails, the session's line, else the old line, with the error shown.
  const b = l.buffer, last = lines.length, windows = Ed.allWindows().filter(w => w.buffer === b);
  let failed: unknown;
  const target = (p: number) => {
    const n = Ed.lineNoB(b, p), key = shownAt(l, n)?.row.key, found = shown.find(s => s.row.key === key)?.line;
    let line: unknown = found ?? n;
    if (!failed) try {
      line = L.call('agent-sessions-point-line', [found ?? false, n]);
      if (!Number.isInteger(line)) signal('wrong-type-argument', 'agent-sessions-point-line must return a line number', line as SchemeValue);
    } catch (e) { failed = e; line = found ?? n; }
    return { line: Math.max(1, Math.min(line as number, last)), column: p - Ed.lineStartB(b, n) };
  };
  const place = ({ line, column }: ReturnType<typeof target>) => { const start = Ed.lineStartB(b, line); return Math.min(start + column, Ed.eol(b.rope, start)); };
  const point = target(b.pt), points = windows.map(w => target(w.pt));
  if (failed) Ed.reportError(failed);
  draw(b, lines);
  l.shown = shown; l.groupLines = groupLines;
  b.pt = place(point); windows.forEach((w, i) => { w.pt = place(points[i]); });
}
function update(l: List, value: unknown) {
  if (!object(value)) return;
  l.status = label(value.status); l.rows = rowsOf(value, l.rows); redraw(l); Ed.motion?.refresh();
}
function retire(data: EdBuffer) { queueMicrotask(() => Ed.retireOwnedBuffer(data, () => list?.data !== data)); }
async function openList(display: boolean): Promise<EdBuffer> {
  const frame = here(), id = await call('agent-sessions');
  if (id !== DATA_ID) return signal('user-error', 'The agent hub sent no session list') as never;
  const data = H.localAgentSessions ? await H.localAgentSessions.open(id) : (await Ed.sync.open(id))!;
  if (!list || !E.buffers.includes(list.buffer)) {
    const b = Ed.getBufferCreate(String(L.call('generate-new-buffer-name', ['*Agent Sessions*'])));
    b.id = LIST_ID; Ed.switchMajorMode(b, 'agent-sessions-mode'); b.readOnly = true; b.evilState = 'motion';
    Ed.makeLocal(b, 'truncate-lines'); b.locals!.set('truncate-lines', true);
    list = { buffer: b, data: null, status: '', rows: [], forest: [], shown: [], groupLines: [], expanded: false, cache: new Map(), layout: false, shape: '' };
  }
  if (list.data !== data) {
    if (list.data) retire(list.data);
    list.data = data; update(list, data.meta?.locals?.agentRows);
  }
  if (display) {
    if (!frameLive(frame)) return signal('user-error', 'The frame that asked for the session list has closed') as never;
    if (frame !== here()) return signal('user-error', 'The frame that asked for the session list is no longer selected') as never;
    Ed.setWindowBuffer(list.buffer); E.current = list.buffer; Ed.scheduleRender();
  }
  return list.buffer;
}
function listOf(h: Handle): List {
  if (!frameLive(h.frame)) return signal('user-error', 'The frame of this session list has closed') as never;
  if (!list || list.buffer !== h.buffer || !E.buffers.includes(h.buffer)) return signal('user-error', 'This session list was killed') as never;
  return list;
}
const handle = (set: WeakSet<object>, x: SchemeValue, what: string) =>
  (set.has(x as object) ? x as unknown as Handle : signal('wrong-type-argument', `Expected ${what}`, x) as never);
function rowHandle(frame: object, l: List, row: Row): SchemeValue {
  const h: Handle = { frame, buffer: l.buffer, key: row.key, epoch: row.epoch, __print: () => '#<agent-session-row>' };
  rows.add(h); return h as unknown as SchemeValue;
}
L.D('agent-list', '[BUFFER]', 'The session list BUFFER as #(LIST ROWS GROUP-LINES EXPANDED?), or #f. LIST is bound to this frame and BUFFER, ROWS counts the rows shown and GROUP-LINES are (LINE . GROUP) for each group heading, LINE one-based.', ([x]: SchemeValue[]) => {
  const b = Ed.toBuffer(L.absent(x) ? false : x);
  if (!list || list.buffer !== b) return false;
  const h: Handle = { frame: here(), buffer: b, __print: () => '#<agent-session-list>' };
  lists.add(h); return [h as unknown as SchemeValue, list.shown.length, L.listOf(list.groupLines), list.expanded];
});
L.D('agent-list-room', '', 'Where the session list is shown, as #(BUFFER COLUMNS ROWS) of the window, or #f when no window shows it.', () => {
  const w = list && Ed.allWindows().find(w => w.buffer === list!.buffer);
  if (!w) return false;
  const { cols, rows } = Ed.display.textRoom(w); return [w.buffer, cols, rows];
});
L.D('agent-rows', 'LIST FROM COUNT', 'Up to 64 rows shown in LIST from index FROM, in order, as #(ROW LINE ID OBSERVED? WAITING? EXITED?). ROW is bound to the frame and list of LIST and the incarnation shown; ID is a label only.', ([x, from, n]: SchemeValue[]) => {
  const owner = handle(lists, x, 'an agent session list'), l = listOf(owner), start = count(from), records: SchemeValue[] = [];
  for (const { row, line } of l.shown.slice(start, start + Math.min(count(n), PAGE))) {
    records.push([rowHandle(owner.frame, l, row), line, row.record[0], row.record[1], row.record[8], row.record[9]]);
  }
  return records;
});
L.D('agent-list-expand!', 'LIST EXPANDED?', 'Show every row of each group of LIST, or only as many as agent-sessions-groups gives. Returns #t.', ([x, on]: SchemeValue[]) => {
  const l = listOf(handle(lists, x, 'an agent session list'));
  l.expanded = L.truthy(on); redraw(l); return true;
});
L.D('agent-list-all', 'LIST', 'Every agent of LIST, shown or not, each before the agents it started, as #(ROW DEPTH RECORD), RECORD the vector agent-sessions-row-layout takes.', ([x]: SchemeValue[]) => {
  const owner = handle(lists, x, 'an agent session list'), l = listOf(owner), all: SchemeValue[] = [];
  const walk = (entries: Entry[]) => { for (const { row, laid, below } of entries) { all.push([rowHandle(owner.frame, l, row), laid.depth, row.record.slice()]); walk(below); } };
  walk(l.forest); return all;
});
/* What a row of this frame's list stands for: the incarnation the list still has. */
function rowOf(x: SchemeValue): Row {
  const h = handle(rows, x, 'an agent session row'), l = listOf(h), row = l.rows.find(r => r.key === h.key);
  if (h.frame !== here()) return signal('user-error', 'This row belongs to another frame') as never;
  if (!row) return signal('user-error', 'That session is no longer listed') as never;
  if (row.epoch !== h.epoch) return signal('user-error', 'The session on that row was replaced; refresh the list and choose it again') as never;
  return row;
}
const shownHere = () => row()?.row.key;
Ed.blockingEditorPrimitive('agent-row-open', 'ROW', 'Open the transcript of ROW, a session the hub runs, at the incarnation it shows, unless another buffer or place is selected before it arrives. Returns #f.', async ([x]) => {
  const row = rowOf(x), from = E.current, at = shownHere();
  if (!row.sid) return signal('user-error', 'The hub does not run this session; agent-tree-open shows its history');
  const check = () => {
    rowOf(x);
    if (E.current !== from || shownHere() !== at) signal('user-error', 'Point is no longer on that row');
  };
  const opened = await call('agent-session-open', row.epoch === undefined ? [row.sid] : [row.sid, row.epoch]);
  if (typeof opened !== 'string') return signal('user-error', 'No session buffer returned');
  check();
  const b = H.localAgentSessions ? await H.localAgentSessions.open(opened) : (await Ed.sync.open(opened))!;
  check();
  Ed.setWindowBuffer(b); E.current = b; Ed.scheduleRender(); return false;
});
/* The reported session a row stands for, or #f for a session the hub runs. */
function reported(x: SchemeValue): { id: string; name: string } | false {
  const row = rowOf(x);
  return row.observedId ? { id: row.observedId, name: row.record[11] as string } : false;
}
/* A draft's target from a row of this frame's list. */
function target(x: SchemeValue): { sid: string; epoch: number } {
  if (!rows.has(x as object)) return Ed.agentTranscript.target(x);
  const row = rowOf(x);
  if (!row.sid || typeof row.epoch !== 'number') return signal('user-error', HUB_ONLY) as never;
  return { sid: row.sid, epoch: row.epoch };
}
/* Signals, distinctly from a handle already stale when the command began, that what was shown changed since WHEN. */
function still(x: SchemeValue, when: string) {
  try { target(x); } catch { signal('user-error', `The session shown was replaced or closed since ${when}; nothing was sent`); }
}
Ed.blockingEditorPrimitive('%agent-sessions-open', 'SHOW?', 'Open the session list, refreshed from the hub, and show it when SHOW? (internal).', async ([display]) => openList(L.truthy(display)));
Ed.blockingEditorPrimitive('%agent-session-reopen', '', 'Open the session in the current transcript again and return #t, or #f when the current buffer shows no session (internal).', async () => {
  const b = E.current, frame = here(), s = b.meta?.locals?.agentSession as { sid: string } | undefined;
  if (!s) return false;
  const id = await call('agent-session-open', [s.sid]);
  if (frame !== here() || E.current !== b) return signal('user-error', 'The transcript to refresh is no longer selected');
  await show(id as string); return true;
});
const killed = H.bufferKilled;
H.bufferKilled = b => {
  killed?.(b);
  if (list?.buffer === b) { const data = list.data; list = null; if (data) retire(data); }
  else if (list?.data === b) list.data = null;
};

function row(): Shown | undefined {
  return list && E.current === list.buffer ? shownAt(list, Ed.lineNoB(list.buffer, list.buffer.pt)) : undefined;
}
function selected(): string {
  const r = row()?.row, s = E.current.meta?.locals?.agentSession as { sid: string; observed?: boolean } | undefined;
  if (r?.observedId) return signal('user-error', HUB_ONLY) as never;
  if (s?.observed) return signal('user-error', 'This is a terminal session, which the hub cannot prompt') as never;
  const sid = r?.sid || s?.sid;
  return sid || signal('user-error', 'No agent session here') as never;
}
const isList = (b: EdBuffer) => list?.buffer === b;
/* Signals when the command's frame no longer has the keyboard; a later await in it must not act elsewhere. */
function inFrame() {
  const frame = here();
  return () => { if (here() !== frame || !frameLive(frame)) signal('user-error', 'The frame changed; nothing more was done'); };
}
Ed.agentSessions = { rpc, call: ask, show, open, selected, isList, state, onChange, target, still, inFrame, reported, isRow: x => rows.has(x as object) };
CMD('agent-session-open', async () => {
  requireConnection();
  return [await Ed.readMini('Session: ', '', null)];
}, 'SID', 'Show the session journal in its transcript buffer.', async ([sid]: SchemeValue[]) => {
  await open(typeof sid === 'string' && sid ? sid : selected()); return false;
});
if (steer) {
CMD('agent-session-start', '', '', 'Start an agent on a configured host, in a directory.', async () => {
  const info = await rpc('agent-session-info') as { host: string; agents: { name: string }[]; hosts: { name: string; agents: { name: string }[] }[] };
  const offered = [{ name: info.host, agents: info.agents }, ...(info.hosts || [])].filter(h => h.agents?.length);
  if (!offered.length) return signal('user-error', 'The configured agent hub offers no agents on any host');
  const hosts = offered.map(h => h.name);
  const host = await Ed.readMini('Host: ', hosts[0], () => hosts, { require: true });
  const agents = offered.find(h => h.name === host)!.agents;
  const agent = await Ed.readMini('Agent: ', '', () => agents.map(a => a.name), { require: true });
  const cwd = await Ed.readMini('Agent directory (on ' + host + '): ', '', null);
  await show(await rpc('agent-session-start', [{ agent, host, cwd }]) as string); return false;
});
/* ---------- steering for scm/agent-sessions.scm ----------
   Scheme names a session only by a transcript VIEW or session list ROW handle of this frame, and a mode or value only
   by its index in the offers last shown for that handle. Cancel, mode and config go out at once only when the device
   key that started the command was pressed on that view or row (Ed.takeFreshKey); otherwise, and for remove always,
   after a fresh y. What is confirmed is captured before the question, and the handle is checked again before dispatch. */
interface Offer { id: string; label: string; current?: string; values?: { value: unknown; label: string }[] }
/* THREAD is the command that was shown them; FRESH, whether the device key that started it was pressed on the handle's
   view or row. Only that command's next mode or config action for the handle may use it, once. */
const offers = new WeakMap<object, { frame: object; kind: string; list: Offer[]; thread: unknown; fresh: boolean }>();
/* Whether KEY, the device key that started this command, was pressed on what handle X shows, unchanged since. */
function under(x: SchemeValue, key: EdFreshKey | undefined): boolean {
  if (!key) return false;
  if (rows.has(x as object)) {
    const h = x as unknown as Handle, s = list && list.buffer === key.buffer && key.buffer.ver === key.ver ? shownAt(list, Ed.lineNoB(key.buffer, key.pt)) : undefined;
    return h.buffer === key.buffer && !!s && s.row.key === h.key && s.row.epoch === h.epoch;
  }
  const v = x as unknown as { buffer: EdBuffer; sid: string; epoch: number }, m = (key.locals as Wire | undefined)?.agentSession as Wire | undefined;
  return v.buffer === key.buffer && m?.sid === v.sid && m?.epoch === v.epoch;
}
Ed.blockingEditorPrimitive('agent-offers', 'HANDLE KIND', 'What the session HANDLE shows offers: for KIND mode, up to 64 labels; for config, up to 64 options #(LABEL CURRENT VALUES), CURRENT a label or #f and VALUES up to 64 labels. Labels are at most 256 units.', async ([x, k]) => {
  // The key is taken here, before any await, and serves only the mode or config choice from these offers.
  const key = Ed.takeFreshKey(), thread = L.S.threadState, fresh = under(x, key);
  const kind = L.S.sym(k).name, shown = target(x), frame = inFrame(), check = () => { frame(); target(x); };
  if (kind !== 'mode' && kind !== 'config') return signal('wrong-type-argument', 'KIND is mode or config', k);
  const info = await call('agent-session-details', [shown.sid, shown.epoch]) as Wire | undefined;
  check();
  const array = (v: unknown) => (Array.isArray(v) ? v.filter(object) : []).slice(0, PAGE);
  const named = (o: Wire) => label(`${o.id}: ${o.name || o.id}`);
  let list: Offer[];
  if (kind === 'mode') {
    list = array((info?.modes as Wire | undefined)?.availableModes ?? info?.availableModes).filter(m => typeof m.id === 'string').map(m => ({ id: m.id as string, label: named(m) }));
    if (!list.length) return signal('user-error', 'This session offers no modes');
  } else {
    list = array(info?.configOptions).filter(o => typeof o.id === 'string').map(o => ({ id: o.id as string, label: named(o),
      current: o.currentValue === undefined ? undefined : label(o.currentValue),
      values: array(array(o.options).flatMap(v => Array.isArray(v.options) ? v.options : [v])).map(v => ({ value: v.value, label: label(v.value) })) }));
    if (!list.length) return signal('user-error', 'This session offers no configuration options');
  }
  offers.set(x as object, { frame: here(), kind, list, thread, fresh });
  return L.listOf(list.map(o => kind === 'mode' ? o.label : [o.label, o.current ?? false, L.listOf(o.values!.map(v => v.label))]));
});
Ed.blockingEditorPrimitive('agent-act', 'HANDLE ACTION [I [J]]', 'Steer the session HANDLE shows. ACTION is cancel (its turn), remove (end and forget it), mode (offer I) or config (option I, value J), as agent-offers last gave them for HANDLE; revive is refused. Returns #t once the hub accepted it, #f when declined at the question.', async ([x, a, i, j]) => {
  // check signals once the frame lost the keyboard or the view or row no longer shows the incarnation asked about.
  const key = Ed.takeFreshKey(), action = L.S.sym(a).name, shown = target(x), frame = inFrame(), check = () => { frame(); still(x, 'you confirmed'); };
  const who = `${label(shown.sid)} (createdAt ${shown.epoch})`, offered = offers.get(x as object);
  // A mode or config choice is fresh only through the key its offers took; a key is never used for another action.
  let fresh = action === 'cancel' && under(x, key);
  if (offered && (action === 'mode' || action === 'config')) {
    fresh = offered.fresh && offered.thread === L.S.threadState; offered.fresh = false;
  }
  const pick = <T>(xs: T[] | undefined, n: SchemeValue, what: string) => (Number.isInteger(n) && xs?.[n as number]) || signal('user-error', `That ${what} was not offered`) as never;
  let body: Wire = {}, question: string;
  if (action === 'revive') return signal('user-error', 'Revive is refused: the agent hub has no incarnation-guarded revive route');
  if (action === 'mode' || action === 'config') {
    if (offered?.kind !== action || offered.frame !== here()) return signal('user-error', `Show the session's ${action} offers again first`);
    const o = pick(offered.list, i, action === 'mode' ? 'mode' : 'option');
    if (action === 'mode') { body = { modeId: o.id }; question = `Set ${who} to mode ${o.label}?`; }
    else {
      const v = pick(o.values, j, 'value');
      if (typeof v.value !== 'string' && typeof v.value !== 'boolean') return signal('user-error', 'That value cannot be set from Edwin');
      body = { id: o.id, value: v.value }; question = `Set ${o.label} of ${who} to ${v.label}?`;
    }
  } else if (action === 'cancel') question = `Cancel the turn of ${who}?`;
  else if (action === 'remove') question = `Remove ${who}?`;
  else return signal('wrong-type-argument', 'ACTION is cancel, remove, revive, mode or config', a);
  if (!fresh) {
    if (!await Ed.yesOrNo(question, check, true)) return false;
    check();
  }
  // Checked before dispatch only: once sent, the hub's answer is reported whatever has the keyboard now.
  await call(`agent-session-${action}`, [shown.sid, { ...body, epoch: shown.epoch }]);
  return true;
});
}
{
  const map = new Ed.Keymap(); L.set('agent-sessions-mode-map', map); Ed.modeParents.set('agent-sessions-mode', 'special-mode');
  E.aux.set('agent-sessions-mode:motion', map); E.aux.set('agent-sessions-mode:normal', map);
  Ed.defineKey(map, Ed.kbd('q'), intern('quit-window'));
  if (steer) for (const [key, cmd] of [['a', 'agent-session-start'], ['!', 'agent-session-answer']]) Ed.defineKey(map, Ed.kbd(key), intern(cmd));
}
const prevMeta = H.bufferMeta;
H.bufferMeta = (b, locals, ver) => {
  if (prevMeta) prevMeta(b, locals, ver);
  if (locals.agentSession) b.evilState = 'motion';
  if (list && b === list.data) { try { update(list, locals.agentRows); } catch (e) { Ed.reportError(e); } }
  if (locals.agentState) {
    const value = state(b), revision = JSON.stringify(value);
    if (revision !== revisions.get(b)) {
      revisions.set(b, revision);
      for (const fn of [...(listeners.get(b) || [])]) { try { fn(value); } catch (e) { Ed.reportError(e); } }
    }
  }
};
Ed.MODE_NAMES['agent-sessions-mode'] = 'Agent Sessions';
Ed.installAgentTranscript(steer); Ed.installAgentPrompts(steer); Ed.installAgentTree(steer, call);
try { L.evalText("(require 'agent-sessions)"); } catch (e) { Ed.message(`Error in agent-sessions.scm: ${Ed.errorText(e)}`); }
};
