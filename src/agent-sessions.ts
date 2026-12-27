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
   written in, so only that has CALL itself (agent-tree.ts); a task for a new agent, only from its line or that window. */
async function ask(cmd: string, args: unknown[] = []): Promise<unknown> {
  if (cmd === 'agent-message' || cmd === 'agent-fork') return signal('user-error', `${cmd} is sent only from the window the message is written in`);
  if (cmd === 'agent-start') return signal('user-error', 'agent-start is sent only from the line or window the task is written in');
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
  Ed.setWindowBuffer(b); E.current = b; if (b === list?.buffer) redraw(list); Ed.scheduleRender(); return b;
}
async function open(sid: string, epoch?: number): Promise<EdBuffer> { return show(await call('agent-session-open', epoch === undefined ? [sid] : [sid, epoch]) as string); }

/* ---------- the session list for scm/agent-sessions.scm ----------
   The daemon, or the in-process owner, publishes the agents as bounded data in a hidden buffer. Scheme draws them as
   blocks of the surface *Agent Sessions* (agent-tree.ts), one to an agent under its KEY, and is asked again at every
   change. A record whose data did not change stays the same object, so Scheme lays out only what did. It names an agent
   to act on by a ROW handle, bound to this frame, the list and the incarnation it shows. */
const LIST_ID = 'name:*Agent Sessions*', DATA_ID = 'name: *Agent Session Rows*', MAX_ROWS = 2048;
// The owner holds at most 1024 sessions and 1024 observed rows and refuses more, so MAX_ROWS never cuts its list;
// it bounds what any rows buffer can hand the layout.
const PAGE = 64, UPDATED = 15;
type Wire = Record<string, unknown>;
interface Row { key: string; sid?: string; observedId?: string; epoch?: number; record: SchemeValue[]; data: string; agent?: string; helper?: string }
interface List { buffer: EdBuffer; data: EdBuffer | null; status: string; rows: Row[]; works: Map<string, Work>; starts: SchemeValue[][]; offers: SchemeValue[][] }
interface Handle { frame: object; buffer: EdBuffer; key?: string; epoch?: number; __print(): string }
let list: List | null = null;
const HUB_ONLY = 'The hub does not run this session; P sends it a message';
const lists = new WeakSet<object>(), rows = new WeakSet<object>();
const object = (x: unknown): x is Wire => !!x && typeof x === 'object' && !Array.isArray(x);
const objects = (x: unknown) => (Array.isArray(x) ? x.filter(object) : []);
const label = (x: unknown) => Ed.display.cut(String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' '), 256);
const here = () => E.frame ?? E.implicit;
const frameLive = (f: object) => f === E.implicit || E.frames.includes(f as EdFrame);
const whole = (x: unknown) => (Number.isSafeInteger(x) ? x as number : 0);
function rowsOf(value: Wire, before: Row[]): Row[] {
  const known = new Map(before.map(row => [row.key, row]));
  return (Array.isArray(value.rows) ? value.rows.slice(0, MAX_ROWS) : []).filter(r => object(r) && (typeof r.sid === 'string' || typeof r.observedId === 'string')).map((r: Wire) => {
    const sid = typeof r.sid === 'string' ? r.sid : undefined, observedId = sid === undefined ? r.observedId as string : undefined;
    const key = sid === undefined ? 'o:' + observedId : 's:' + sid, old = known.get(key);
    const record = [key, typeof r.parent === 'string' ? r.parent : false, label(sid ?? observedId), sid === undefined, label(r.state), label(r.why), whole(r.place), label(r.ask), r.permission === true,
      label(r.doing), label(r.said), r.ended === true, r.unread === true, label(r.end), whole(r.since), whole(r.updated), label(r.number), label(r.name), label(r.type), label(r.task),
      label(r.project), label(r.folder), label(r.harness), label(r.model), label(r.host), typeof r.epoch === 'number' && r.epoch];
    // When it was last heard of changes with every event and is on no line, so it alone makes no other record.
    const data = JSON.stringify(record.toSpliced(UPDATED, 1)), same = old?.data === data;
    if (same) old.record[UPDATED] = record[UPDATED];
    return { key, sid, observedId, epoch: typeof r.epoch === 'number' ? r.epoch : undefined, data, record: same ? old.record : record, agent: observedId ?? (typeof r.observed === 'string' ? r.observed : undefined), helper: typeof r.helper === 'string' ? r.helper : undefined };
  });
}
/* ---------- what the agents are doing, for the signs of scm/agent-signs.scm ----------
   A row brings the agent's last events. They are no part of its record, so its line is not made again for them; whoever
   shows them asks for the work and reads it anew each time. Times are beats
   (motion-beat). A hub's clock may be ahead, and its word takes a while: a newest event from the future, or of the last
   three seconds, is taken to have come when it was first seen here, so that it is not half over when it is shown. */
interface Work { state: string; since: number; events: { at: number; kind: string }[]; newest: number; ahead: number }
const BEAT = 1000 / 12, FADE = 24;
const beatOf = (w: Work, at: number) => Math.floor((at - w.ahead) / BEAT);
const STANDS: Record<string, string> = { needs_you: 'ask', stalled: 'fail', failed: 'fail', queued: 'wait', waiting: 'wait', turn_ended: 'done', unsaid: 'done', done: 'done' };
function workOf(r: Wire, before: Work | undefined): Work {
  const time = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
  const events = (Array.isArray(r.events) ? r.events.slice(-32) : []).filter(e => Array.isArray(e) && time(e[0]) && typeof e[1] === 'string')
    .map(e => ({ at: e[0] as number, kind: label(e[1]) })).sort((a, b) => a.at - b.at);
  const newest = events.at(-1)?.at ?? 0, early = newest - Date.now(), ahead = before && before.newest === newest ? before.ahead : early > -3000 ? early : 0;
  const word = String(r.state);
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
  return list?.works.get(w.key) ?? NO_WORK;
}
L.D('agent-work', 'AGENT', 'What AGENT is doing, for work-state, work-since, work-output and work-log, or #f when the session list does not have it. AGENT is an agent, a record of the list, its key, or a row. It goes on as the agent does, and is at rest once the agent is no longer listed.', ([x]: SchemeValue[]) => {
  let key = typeof x === 'string' ? x : Array.isArray(x) ? x[0] as string : rows.has(x as object) ? (x as unknown as Handle).key : undefined;
  if (key === undefined) { const { id, agent } = Ed.agentOf!(x), of = agent && `${id}/${agent}`; key = list?.rows.find(r => of ? r.helper === of : r.agent === id)?.key; }
  return key !== undefined && list?.works.has(key) ? new AgentWork(key) as unknown as SchemeValue : false;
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

/* ---------- agents that are being started ----------
   The owner carries a start out and says beside the rows how each stands. The key that makes it one start, however often it
   is sent, is made here, and until the owner has the task it is kept here: a connection to edwind that breaks loses none,
   and when it is back the same start goes out again. */
interface Unsent { wire: Wire; why: string; failed: boolean; taken: boolean }
const unsent = new Map<string, Unsent>();
/* #(KEY STATE WHY ROW TEXT): ROW is the key of the row of its session once the hub has it, or #f. */
function startsOf(value: Wire): SchemeValue[][] {
  const known = objects(value.starts).map(s => [label(s.key), intern(label(s.state)), Ed.display.cut(String(s.why ?? ''), 1024), typeof s.sid === 'string' && 's:' + s.sid, label(s.text)]);
  for (const [key, u] of unsent) if (u.taken || known.some(s => s[0] === key)) unsent.delete(key);
  return [...known, ...[...unsent].map(([key, u]) => [key, intern(u.failed ? 'failed' : 'starting'), u.why, false, label(u.wire.text)])];
}
/* The starts as they are now that one kept here changed. */
function restart() {
  if (!list) return;
  const value = list.data?.meta?.locals?.agentRows;
  list.starts = startsOf(object(value) ? value : {}); redraw(list);
}
async function deliver(key: string, u: Unsent) {
  const cmd = 'agent-start', args = [u.wire];
  const error = H.localAgentSessions ? await call(cmd, args).then(() => undefined, e => ({ condition: 'user-error', report: Ed.errorText(e) })) : (await Ed.sync.call({ cmd, args })).error;
  if (!error) { u.taken = true; return; }
  if (error.condition === 'offline' || error.condition === 'disconnected') u.why = 'Edwin has lost edwind; the task goes out when it is back';
  else { u.failed = true; u.why = error.report || error.condition; }
  if (unsent.get(key) === u) restart();
}
function begin(wire: Wire): string {
  const key = Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
  if (typeof wire.instead === 'string') unsent.delete(wire.instead);
  const u = { wire: { ...wire, key }, why: '', failed: false, taken: false };
  unsent.set(key, u); void deliver(key, u); restart(); return key;
}
Ed.sync?.on('state', state => { if (state === 'online') for (const [key, u] of unsent) if (!u.failed && !u.taken) { u.why = ''; void deliver(key, u); } });
L.D('agent-list-starts', 'LIST', 'The agents asked for from LIST, or elsewhere, that are being started or did not start, each #(KEY STATE WHY ROW TEXT): STATE starting, started, listed (its session has a row), failed or unknown, ROW the key of that row or #f, TEXT the task on one line.', ([x]: SchemeValue[]) =>
  L.listOf(listOf(handle(lists, x, 'an agent session list')).starts));
L.D('agent-list-offers', 'LIST', 'The agents that the hub of LIST can start, each #(AGENT HOST COPIES?), its own host first: with COPIES? it works in a copy of the project.', ([x]: SchemeValue[]) =>
  L.listOf(listOf(handle(lists, x, 'an agent session list')).offers));

function redraw(l: List) { L.call('agent-sessions-draw!', [l.buffer]); }
function update(l: List, value: unknown) {
  if (!object(value)) return;
  const { rows, status, starts } = l, works = objects(value.rows);
  l.status = label(value.status); l.rows = rowsOf(value, rows); l.starts = startsOf(value);
  l.offers = objects(value.offers).map(o => [label(o.agent), label(o.host), o.copies === true]);
  l.works = new Map(works.map((r): [string, Work] => { const key = typeof r.sid === 'string' ? 's:' + r.sid : 'o:' + r.observedId; return [key, workOf(r, l.works.get(key))]; }));
  // Events alone are for the signs, which are painted without the list being drawn.
  if (l.status !== status || l.rows.length !== rows.length || l.rows.some((r, i) => r.record !== rows[i].record) || JSON.stringify(l.starts) !== JSON.stringify(starts)) redraw(l);
  Ed.motion?.refresh();
}
function retire(data: EdBuffer) { queueMicrotask(() => Ed.retireOwnedBuffer(data, () => list?.data !== data)); }
async function openList(display: boolean): Promise<EdBuffer> {
  const frame = here(), id = await call('agent-sessions');
  if (id !== DATA_ID) return signal('user-error', 'The agent hub sent no session list') as never;
  const data = H.localAgentSessions ? await H.localAgentSessions.open(id) : (await Ed.sync.open(id))!;
  if (!list || !E.buffers.includes(list.buffer)) {
    const b = Ed.getBufferCreate(String(L.call('generate-new-buffer-name', ['*Agent Sessions*'])));
    b.id = LIST_ID; Ed.agentSurface.show(b, 'agent-sessions-mode'); b.evilState = 'motion';
    Ed.makeLocal(b, 'display-line-numbers'); b.locals!.set('display-line-numbers', false);
    list = { buffer: b, data: null, status: '', rows: [], works: new Map(), starts: [], offers: [] };
  }
  if (list.data !== data) {
    if (list.data) retire(list.data);
    list.data = data; update(list, data.meta?.locals?.agentRows);
  }
  if (display) {
    if (!frameLive(frame)) return signal('user-error', 'The frame that asked for the session list has closed') as never;
    if (frame !== here()) return signal('user-error', 'The frame that asked for the session list is no longer selected') as never;
    Ed.setWindowBuffer(list.buffer); E.current = list.buffer; redraw(list); Ed.scheduleRender();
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
L.D('agent-list', '[BUFFER]', 'The session list that BUFFER shows, bound to this frame, or #f.', ([x]: SchemeValue[]) => {
  const b = Ed.toBuffer(L.absent(x) ? false : x);
  if (!list || list.buffer !== b) return false;
  const h: Handle = { frame: here(), buffer: b, __print: () => '#<agent-session-list>' };
  lists.add(h); return h as unknown as SchemeValue;
});
L.D('agent-list-records', 'LIST', 'Every agent of LIST as a vector of its record, whose fields scm/agent-sessions.scm names; one whose data did not change is the same vector as before. The strings are at most 256 units, without controls.', ([x]: SchemeValue[]) =>
  listOf(handle(lists, x, 'an agent session list')).rows.map(row => row.record));
L.D('agent-list-status', 'LIST', 'How the owner of LIST stands with the agent hub, in words.', ([x]: SchemeValue[]) => listOf(handle(lists, x, 'an agent session list')).status);
L.D('agent-list-row', 'LIST KEY', 'The ROW of the agent KEY of LIST, bound to the frame of LIST and the incarnation shown.', ([x, key]: SchemeValue[]) => {
  const owner = handle(lists, x, 'an agent session list'), l = listOf(owner), row = l.rows.find(r => r.key === key);
  return row ? rowHandle(owner.frame, l, row) : signal('user-error', 'That session is no longer listed');
});
/* What a row of this frame's list stands for: the incarnation the list still has. */
function rowOf(x: SchemeValue): Row {
  const h = handle(rows, x, 'an agent session row'), l = listOf(h), row = l.rows.find(r => r.key === h.key);
  if (h.frame !== here()) return signal('user-error', 'This row belongs to another frame') as never;
  if (!row) return signal('user-error', 'That session is no longer listed') as never;
  if (row.epoch !== h.epoch) return signal('user-error', 'The session on that row was replaced; refresh the list and choose it again') as never;
  return row;
}
const shownHere = () => row()?.key;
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
  return row.observedId ? { id: row.observedId, name: row.record[17] as string } : false;
}
/* What the owner knows beyond the list of the agent a row stands for. */
function more(x: SchemeValue): Promise<unknown> {
  const row = rowOf(x); return call('agent-peek', [row.sid === undefined ? { id: row.observedId } : { sid: row.sid, epoch: row.epoch }]);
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

function row(b = E.current, at = b.pt): Row | undefined {
  const key = list && b === list.buffer ? Ed.agentSurface.key(b, at) : undefined;
  return key === undefined ? undefined : list!.rows.find(r => r.key === key);
}
function selected(): string {
  const r = row(), s = E.current.meta?.locals?.agentSession as { sid: string; observed?: boolean } | undefined;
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
Ed.agentSessions = { rpc, call: ask, show, open, selected, isList, state, onChange, target, still, inFrame, reported, more, isRow: x => rows.has(x as object) };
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
/* ---------- the line for a new agent, for scm/agent-sessions.scm ----------
   The task goes out at once when a device RET ended the line that this command read, else after a fresh y. */
let typed: { text: string; thread: unknown } | undefined, left: SchemeValue | undefined;
const startLine = () => (E.mini?.opts.kind === 'agent-start' ? E.mini : signal('user-error', 'No task is being typed') as never);
Ed.blockingEditorPrimitive('agent-start-read', 'PROMPT INITIAL CHANGED', 'Read a task for a new agent in the minibuffer, with the keys of minibuffer-agent-start-map, and return it, or #(WHAT TEXT) when a key left the line with agent-start-leave. CHANGED gets the text at the start and at every change.', async ([prompt, initial, changed]) => {
  const tell = L.toFn(changed), thread = L.S.threadState;
  let now = '', fresh = false;
  typed = left = undefined;
  try {
    const text = await Ed.readMini(L.S.str(prompt), L.S.str(initial), null, { kind: 'agent-start', onChange: t => { now = t; L.apply(tell, [t]); }, onFreshSubmit: () => { fresh = true; } });
    if (fresh) typed = { text, thread };
    return text;
  } catch (e) {
    if (left === undefined) throw e;
    return [left, now];
  }
});
L.D('agent-start-leave', 'WHAT', 'End the line that agent-start-read reads: it returns the symbol WHAT with the text.', ([what]: SchemeValue[]) => { startLine(); left = L.S.sym(what); Ed.abortMini(); return false; });
L.D('agent-start-prompt!', 'PROMPT', 'Let PROMPT stand before the line that agent-start-read reads.', ([prompt]: SchemeValue[]) => { startLine().prompt = L.S.str(prompt); Ed.scheduleRender(); return false; });
Ed.blockingEditorPrimitive('agent-start-read-folder', 'FOLDERS', 'Read the folder of a new agent, one of FOLDERS or any other, or return #f on C-g.', async ([folders]) => {
  const known = L.arr(folders).map(f => L.S.str(f));
  try { return await Ed.readMini('Folder of the new agent: ', '', () => known, { keepOrder: true, history: [] }); }
  catch (e) { if (L.isQuit(e)) return false; throw e; }
});
Ed.blockingEditorPrimitive('agent-start-send', 'AGENT HOST FOLDER MODE TEXT INSTEAD', 'Start AGENT on HOST in FOLDER with TEXT as its first prompt, in the mode whose id is MODE or, with #f, as its own settings say. INSTEAD is the key of a start that failed and that this one replaces, or #f. Returns the key of the start, whose way agent-list-starts tells, or #f when declined.', async ([agent, host, cwd, mode, text, instead]) => {
  const [name, on, folder, task] = [agent, host, cwd, text].map(x => L.S.str(x)), key = typed, frame = inFrame();
  typed = undefined;
  if ((key?.text !== task || key.thread !== L.S.threadState) && !await Ed.yesOrNo(`Start ${label(name)} on ${label(on)} in ${label(folder)}, ${L.truthy(mode) ? `mode ${label(L.S.str(mode))}` : 'with its own settings'}, with this task?`, frame, true)) return false;
  return begin({ agent: name, host: on, cwd: folder, mode: L.truthy(mode) ? L.S.str(mode) : undefined, text: task, instead: L.truthy(instead) ? L.S.str(instead) : undefined });
});
Ed.blockingEditorPrimitive('agent-start-text', 'KEY', 'What was asked for with the start KEY: #(AGENT HOST FOLDER MODE TEXT).', async ([x]) => {
  const key = L.S.str(x), w = (unsent.get(key)?.wire ?? await call('agent-start-text', [key])) as Wire;
  return [w.agent, w.host, w.cwd, w.mode ?? false, w.text] as SchemeValue[];
});
Ed.blockingEditorPrimitive('agent-start-again', 'KEY', 'Ask the hub again for the start KEY, of which it is not known what became. No second agent starts.', async ([key]) => { await call('agent-start-again', [L.S.str(key)]); return false; });
Ed.blockingEditorPrimitive('agent-start-drop', 'KEY', 'Forget the start KEY and its task. That ends nothing at the hub.', async ([x]) => {
  const key = L.S.str(x), u = unsent.get(key);
  if (!u) await call('agent-start-forget', [key]);
  else if (u.failed) { unsent.delete(key); restart(); }
  else return signal('user-error', 'The hub is still asked to start it');
  return false;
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
    const h = x as unknown as Handle, r = key.buffer.ver === key.ver ? row(key.buffer, key.pt) : undefined;
    return h.buffer === key.buffer && !!r && r.key === h.key && r.epoch === h.epoch;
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
Ed.installAgentTranscript(steer); Ed.installAgentPrompts(steer); Ed.installAgentTree(steer, call, begin);
try { L.evalText("(require 'agent-sessions)"); } catch (e) { Ed.message(`Error in agent-sessions.scm: ${Ed.errorText(e)}`); }
};
