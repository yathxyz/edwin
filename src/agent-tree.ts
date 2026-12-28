/* An agent's history and the messages sent to it, for scm/agent-tree.scm. Scheme names an agent only by an opaque
   handle: a session list ROW, or an AGENT that came with a page of history. It gets bounded plain data and lays it out. */
globalThis.Ed.installAgentTree = function (steer, send, begin) {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
Ed.installAgentSurface();
const { signal, intern } = L;
type Wire = Record<string, unknown>;
/* AGENT is a helper that only its parent's transcript names; ID is then the session whose files hold it. */
interface Agent { id: string; agent?: string; name: string; __print(): string }
const agents = new WeakSet<object>(), api = () => Ed.agentSessions;
const object = (x: unknown): x is Wire => !!x && typeof x === 'object' && !Array.isArray(x);
const objects = (x: unknown) => (Array.isArray(x) ? x.filter(object) : []);
const { cut } = Ed.display;
const text = (x: unknown, most = 4096) => (typeof x === 'string' ? cut(x, most).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, ' ') : '');
const line = (x: unknown) => text(x, 512).replace(/\s+/g, ' ').trim();
const number = (x: unknown): number | false => (typeof x === 'number' && Number.isFinite(x) ? x : false);
const some = (x: unknown): string | false => line(x) || false;
function agent(id: string, inner: string | undefined, name: string): SchemeValue {
  const h: Agent = { id, agent: inner, name, __print: () => '#<agent>' };
  agents.add(h); return h as unknown as SchemeValue;
}
Ed.workbenchAgent = (id, name) => agent(id, undefined, name);
function agentOf(x: SchemeValue): Agent {
  if (agents.has(x as object)) return x as unknown as Agent;
  if (!api().isRow(x)) return signal('wrong-type-argument', 'Expected an agent', x) as never;
  const row = api().reported(x);
  return row ? agent(row.id, undefined, row.name) as unknown as Agent : signal('user-error', 'The hub runs this session; its transcript is its history') as never;
}
Ed.agentOf = agentOf;
const two = (x: unknown): SchemeValue => (Array.isArray(x) && x.length === 2 ? new L.Pair(number(x[0]), number(x[1])) : false);
const doing = (d: unknown): SchemeValue => (object(d) ? [line(d.label), line(d.summary), number(d.at), d.done === true] : false);
/* What came of a prompt: #(CALLS RUNS READS EDITS SEARCHES WEBS MESSAGES HELPERS OTHERS FILES FAILED ENDED ANSWER), ANSWER (ID . TEXT) or #f. */
const DID = ['calls', 'runs', 'reads', 'edits', 'searches', 'webs', 'messages', 'helpers', 'others', 'files', 'failed'];
const didOf = (d: unknown): SchemeValue => (object(d) ? [...DID.map(k => number(d[k]) || 0), number(d.ended), object(d.answer) ? new L.Pair(number(d.answer.id), text(d.answer.text)) : false] : false);
/* #(ID PARENT KIND LABEL TEXT MORE? CHILDREN ERRORS OPEN EDIT? ERROR? AT TOOK STATE DOING AGENT KEY STEP BRANCH DOES FILES LINES NOTE SIZE DID TOKENS) */
function node(n: Wire, root: string): SchemeValue[] {
  const helper = typeof n.agent === 'string' ? n.agent : '', own = typeof n.observed === 'string' ? n.observed : '';
  const says = text(n.text) || line(n.summary);
  return [number(n.id), number(n.parent), intern(line(n.kind)), line(n.label), says, n.body === true, number(n.children) || 0, number(n.errors) || 0, number(n.open) || 0,
    n.edit === true, n.error === true, number(n.at), number(n.took), some(n.state), doing(n.doing),
    own ? agent(own, undefined, says) : helper ? agent(root, helper, says) : false, text(n.key), number(n.step), number(n.branch), some(n.does),
    L.listOf(Array.isArray(n.files) ? n.files.map(line) : []), two(n.lines), n.note ? intern(line(n.note)) : false, number(n.size) || 0, didOf(n.did), two(n.tokens)];
}
function pageOf(page: Wire, a: Agent): SchemeValue {
  if (page.stale === true) return intern('stale');
  const nodes = (xs: unknown) => objects(xs).map(n => node(n, a.id));
  if (Array.isArray(page.hits)) return [text(page.revision), number(page.total), objects(page.hits).filter(h => object(h.node)).map(h =>
    [node(h.node as Wire, a.id), line(h.line), object(h.turn) ? some(h.turn.summary) : false]), page.more === true, number(page.next), number(page.until)];
  const head = object(page.agent) ? page.agent : {};
  const trail = objects(head.trail).filter(s => typeof s.observed === 'string').map(s => new L.Pair(line(s.name), agent(s.observed as string, typeof s.agent === 'string' ? s.agent : undefined, line(s.name))));
  return [text(page.revision), number(page.total), number(page.target), nodes(page.nodes), nodes(page.ancestors),
    [some(head.name), some(head.type), some(head.state), doing(head.doing), L.listOf(trail), some(head.harness), canOf(head.can), didOf(head.did), L.listOf(objects(head.lacks).map(x => new L.Pair(intern(line(x.what)), line(x.why))))], page.reset === true, some(page.notice)];
}
/* What can be done with an agent, as (WHAT . #t or why not). */
const canOf = (x: unknown): SchemeValue => L.listOf(object(x) ? Object.entries(x).map(([k, v]) => new L.Pair(intern(line(k)), v === true || line(v) || 'Workbench gives no reason')) : []);
/* An entry as an alist of what is there: its fields are Workbench's, and none is of one harness alone. Long texts keep every
   character a buffer can show. */
const whole = (x: unknown) => text(x, 1 << 22);
function entryOf(e: Wire, a: Agent): SchemeValue {
  if (e.stale === true) return intern('stale');
  const out: [string, SchemeValue][] = [];
  for (const k of ['does', 'tool', 'path', 'recipient', 'type', 'url', 'directory']) if (typeof e[k] === 'string') out.push([k, line(e[k])]);
  for (const k of ['purpose', 'command', 'query', 'text', 'task']) if (typeof e[k] === 'string') out.push([k, whole(e[k])]);
  for (const k of ['from', 'to']) if (number(e[k]) !== false) out.push([k, number(e[k])]);
  if (e.next) out.push(['more', true]);
  // An argument that is off says nothing; the raw entry has it.
  if (Array.isArray(e.args)) out.push(['args', L.listOf(e.args.filter(p => Array.isArray(p) && p[1] !== 'false').map(p => new L.Pair(line(p[0]), whole(p[1]))))]);
  if (Array.isArray(e.changes)) out.push(['changes', L.listOf(objects(e.changes).map(c => [line(c.path), intern(line(c.how)), some(c.was), whole(c.diff)]))]);
  if (object(e.output)) out.push(['output', [whole(e.output.text), number(e.output.exit), number(e.output.seconds), !!e.output.next]]);
  if (Array.isArray(e.workers)) out.push(['workers', L.listOf(objects(e.workers).map(w => node(w, a.id)))]);
  return L.listOf(out.map(([k, v]) => new L.Pair(intern(k), v)));
}
const progress = (x: unknown): SchemeValue => (object(x) ? [intern(line(x.state)), number(x.at)] : false);
const receipt = (m: Wire): SchemeValue[] => [line(m.id), text(m.text, 8192), number(m.at), number(m.takenAt), progress(m.agent), progress(m.parent)];
function query(a: Agent, q: SchemeValue): Wire {
  const out: Wire = { agent: a.agent };
  for (const e of L.arr(q)) {
    if (!(e instanceof L.Pair)) return signal('wrong-type-argument', 'A query is a list of (FIELD . VALUE)', e) as never;
    out[L.S.sym(e.car).name] = e.cdr instanceof L.Sym ? e.cdr.name : e.cdr;
  }
  if (typeof out.find === 'string') out.find = [...out.find.replace(/[\u0000-\u001f\u007f]/g, ' ')].slice(0, 50).join('');
  return out;
}
function mailbox(a: Agent): string {
  return a.agent === undefined ? a.id : signal('user-error', `${a.name} cannot be reached: Workbench knows it only from its files, not as a running agent`) as never;
}
/* END is the entry it says it ends with. */
function contextOf(page: Wire, a: Agent, end = page.last as Wire | undefined): SchemeValue {
  const { tokens, attached, compacted: c, draft: d, fork } = page as Record<string, Wire | undefined>;
  const says = end && line(end.summary), name = end && line(end.label);
  return [text(page.revision), end ? end.kind === 'tool' && says ? `${name}: ${says}` : says || name! : false, number(page.total) || 0, objects(page.nodes).map(n => node(n, a.id)), number(page.next),
    tokens ? new L.Pair(number(tokens.input) || 0, number(tokens.output) || 0) : false,
    new L.Pair(number(attached?.total) || 0, L.listOf(objects(attached?.items).map(i => new L.Pair(line(i.kind), line(i.path))))),
    c ? [number(c.at), number(c.entries) || 0, some(c.trigger), number(c.tokensBefore), number(c.tokensAfter)] : false,
    d ? [typeof d.text === 'string' ? d.text : '', d.cut === true, number(d.files) || 0] : false,
    fork!.possible === true || line(fork!.reason) || 'Workbench gives no reason'];
}
async function read(a: Agent, q: SchemeValue): Promise<SchemeValue> {
  if (q !== intern('messages')) {
    const { whole, ...asked } = query(a, q);
    if (asked.entry !== undefined) return entryOf(await api().call('agent-tree-entry', [a.id, asked, whole === true]) as Wire, a);
    if (asked.context !== undefined) return contextOf(await api().call('agent-context', [a.id, asked]) as Wire, a);
    return pageOf(await api().call('agent-tree', [a.id, asked]) as Wire, a);
  }
  const r = await api().call('agent-messages', [mailbox(a)]) as Wire;
  return [r.steerable === true, some(r.reason), L.listOf(objects(r.messages).slice(-64).map(receipt))];
}
const PAGE = '#(REVISION TOTAL TARGET NODES ANCESTORS #(NAME TYPE STATE DOING TRAIL HARNESS CAN DID LACKS) RESET? NOTICE), TRAIL a list of (NAME . AGENT), CAN of (WHAT . #t or why not), LACKS of (WHAT . WHY)';
Ed.blockingEditorPrimitive('agent-read', 'AGENT QUERY', `A page of AGENT's history for QUERY, an alist of the tree route's fields: ${PAGE}. With find, #(REVISION TOTAL HITS MORE? NEXT UNTIL), each hit #(NODE LINE TURN); with in all it looks in every word, NEXT goes into after for the rest, and UNTIL is the time it came to when that took too long. stale when the transcript was replaced since the page a revision names. With entry, every word of that entry as an alist of its fields; whole takes in the rest of a very long one. With context, what agent-read-context gives. QUERY messages gives #(REACHABLE? REASON RECEIPTS).`,
  async ([x, q]) => read(agentOf(x), q));
L.D('agent-read-later', 'AGENT QUERY FN', 'As agent-read, without waiting: FN gets the answer between commands or while a prompt waits, or a string saying why there is none. Returns a thunk that forgets it.', ([x, q, fn]: SchemeValue[]) => {
  const a = agentOf(x); return later(() => read(a, q), fn);
});
L.D('agent-row-more-later', 'ROW FN', 'Ask what the list has no room for of the agent of a list ROW, without waiting: FN gets, as with agent-read-later, #(ASK TOOL INPUT DOING SAID ERROR REACHABLE? REASON RECEIPTS), texts of at most 4096 units, or a string. This only reads.', ([x, fn]: SchemeValue[]) => {
  const asked = api().more(x);
  return later(async () => {
    const r = await asked as Wire;
    return [...[r.ask, r.tool, r.input, r.doing, r.said, r.error].map(t => text(t, 4096)), r.steerable === true, some(r.reason), L.listOf(objects(r.messages).slice(-64).map(receipt))];
  }, fn);
});
function later(answers: () => Promise<SchemeValue>, fn: SchemeValue): SchemeValue {
  const give = L.toFn(fn);
  let wanted = true;
  void (async () => {
    let answer: SchemeValue;
    try { answer = await answers(); } catch (e) { answer = Ed.errorText(e) || 'The agent hub did not answer'; }
    const tell = () => { if (wanted) L.apply(give, [answer]); };
    if (E.mini) Ed.runCallback(tell); else Ed.deferCommand(() => { Ed.runTimer(tell); });
  })();
  return () => { wanted = false; return false; };
}
L.D('agent-start-changes-later', 'HOST FOLDER FN', 'Ask Git, without waiting, how many files of the project of FOLDER are not as in its last commit, new ones too: FN gets, as with agent-read-later, the number, the symbol none when FOLDER is in no Git repository, or #f when that cannot be known here, as when this is not the machine HOST.', ([x, y, fn]: SchemeValue[]) => {
  const host = L.S.str(x), folder = L.S.str(y);
  return later(async () => {
    if (!Ed.proc.available() || (await Ed.proc.run(['uname', '-n'], { timeout: 5000, maxBytes: 1024 })).out.trim() !== host) return false;
    if (Ed.host.files?.tree?.entry(folder)?.kind !== 'dir') return false;
    const repo = Vc.repo(folder, 'git');
    if (!repo) return intern('none');
    const r = await Vc.run(repo, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames'], { timeout: 20000, maxBytes: 4 << 20 });
    return r.code === 0 && !r.truncated && !r.timedOut && r.out.split('\0').length - 1;
  }, fn);
});
const words = (field: 'body' | 'raw') => async ([x, revision, id]: SchemeValue[]) => {
  const a = agentOf(x);
  return await api().call('agent-tree-text', [a.id, { agent: a.agent, [field]: number(id), revision: L.S.str(revision, 'agent-read-text') }]) as string;
};
Ed.blockingEditorPrimitive('agent-read-text', 'AGENT REVISION ID', 'Every word of the entry ID of the page of AGENT that REVISION names.', words('body'));
Ed.blockingEditorPrimitive('agent-read-records', 'AGENT REVISION ID', 'The stored records behind the entry ID of the page of AGENT that REVISION names: JSON, one record to a line, as the harness wrote them.', words('raw'));
Ed.blockingEditorPrimitive('agent-read-context', 'AGENT REVISION ID AFTER LIMIT', 'What the model had in front of it at the entry ID of the page of AGENT that REVISION names, LIMIT entries of it from AFTER on, or from the first with #f: #(REVISION LAST TOTAL NODES NEXT TOKENS ATTACHED COMPACTED DRAFT FORK). LAST is what was said or done last in it, in words, or #f, NEXT the AFTER of the next page or #f, TOKENS (IN . OUT) or #f, ATTACHED (TOTAL (KIND . PATH) ...), COMPACTED #(AT ENTRIES TRIGGER BEFORE AFTER) or #f, DRAFT #(TEXT CUT? FILES) when the entry is your own prompt, FORK #t or why no session can start there.',
  async ([x, revision, id, after, limit]: SchemeValue[]) => {
    const a = agentOf(x), rows = async (after: number | false, limit: SchemeValue) => await api().call('agent-context', [a.id, { agent: a.agent, context: number(id), revision: L.S.str(revision, 'agent-read-context'), after: after || undefined, limit: number(limit) }]) as Wire;
    const page = await rows(number(after), limit), last = page.last as Wire | undefined;
    // The last entry is often the output of a tool: what the agent did is the call.
    const deed = (xs: unknown) => objects(xs).findLast(n => /^(?:turn|message|tool)$/.test(String(n.kind)));
    return contextOf(page, a, last && (deed([last]) ?? deed((await rows(Math.max(0, (number(last.id) || 0) - 64), 64)).nodes) ?? last));
  });
L.D('agent-name', 'AGENT', 'What AGENT is called.', ([x]: SchemeValue[]) => agentOf(x).name);
L.D('agent-same?', 'A B', 'Whether A and B are the same agent.', ([a, b]: SchemeValue[]) => { const p = agentOf(a), q = agentOf(b); return p.id === q.id && p.agent === q.agent; });

/* ---------- writing to an agent ---------- */
/* A message is written in a buffer of its own below the window it was asked for in. The host keeps who it is for, so
   nothing can send its text elsewhere, and what was not sent, for the next time. START is what a new agent is started
   with, whose task is written; TO then only names it. */
interface Letter { to: Agent; from: EdWindow | null; fork?: { node: string; revision: string; after: string }; start?: Wire }
const NEW: Agent = { id: '', name: 'a new agent', __print: () => '#<agent>' };
const letters = new Map<EdBuffer, Letter>(), drafts = new Map<string, string>();
/* The addresses a message is on its way to: C-g ends the wait for the answer, not the message. */
const sending = new Set<string>();
const address = ({ to, fork, start }: Pick<Letter, 'to' | 'fork' | 'start'>) => JSON.stringify([to.id, to.agent, fork?.node, start]);
const letter = (): Letter => letters.get(E.current) ?? signal('user-error', 'No message is being written here') as never;
function leave(b: EdBuffer, l: Letter) {
  const w = Ed.windowList().find(w => w.buffer === b), here = w === E.sel;
  if (w && Ed.windowList().length > 1) Ed.deleteWindow(w);
  // An answer that came after C-g leaves the reader where they have gone since.
  if (here && l.from && Ed.windowList().includes(l.from)) Ed.selectWindow(l.from);
  Ed.retireOwnedBuffer(b, () => true);
}
if (steer) {
  Ed.defineMinorMode({ name: 'agent-message-mode', lighter: ' Message: C-c C-c sends, C-c C-k drops', pretty: 'Agent message', doc: 'The keys of a buffer a message to an agent is written in: C-c C-c or ZZ sends it, C-c C-k or ZQ drops it. Closing its window keeps it for the next time.' });
  L.D('agent-compose', 'AGENT &optional FORK', 'Write a message to AGENT in a window below, starting from what was not sent to it the last time. With FORK, #(NODE REVISION AFTER DRAFT), write the first prompt of a new session after the entry whose key is NODE.', ([x, f]: SchemeValue[]) => {
    const a = agentOf(x), given = f ? L.S.vec(f, 'agent-compose') : undefined;
    const fork = given && { node: L.S.str(given[0], 'agent-compose'), revision: L.S.str(given[1], 'agent-compose'), after: line(given[2]) };
    mailbox(a);
    write({ to: a, from: null, fork }, fork ? `Fork after: ${cut(fork.after, 60).trim()}` : `Message to ${cut(a.name, 60).trim()}`, given ? L.S.str(given[3], 'agent-compose') : '');
    return false;
  });
  L.D('agent-start-compose', 'AGENT HOST FOLDER MODE TEXT INSTEAD', 'Write the task of a new agent in a window below, from TEXT on, after what was written there and not sent, unless that has TEXT already; the others are as for agent-start-send. It is sent as a message is.', ([agent, host, cwd, mode, text, instead]: SchemeValue[]) => {
    const [name, on, folder, task] = [agent, host, cwd, text].map(x => L.S.str(x)), optional = (x: SchemeValue) => (L.truthy(x) ? L.S.str(x) : undefined);
    const b = write({ to: NEW, from: null, start: { agent: name, host: on, cwd: folder, mode: optional(mode), instead: optional(instead) } }, `Task for ${cut(line(name), 20)} in ${cut(line(folder), 60)}`, task);
    if (!b.text.includes(task)) { b.text = b.text.trim() ? `${b.text}\n\n${task}` : task; b.pt = b.rope.length; }
    return false;
  });
  /* The buffer that L is written in, in a window: what it held or was kept, else DRAFT. */
  function write(l: Letter, name: string, draft: string): EdBuffer {
    const to = address(l);
    let b = [...letters].find(([b, l]) => Ed.bufferLive(b) && address(l) === to)?.[0];
    if (!b) {
      b = Ed.newFileBuffer(String(L.call('generate-new-buffer-name', [`*${name}*`])));
      const kept = drafts.get(to) ?? draft;
      drafts.delete(to); // This buffer has it now; what it holds when it is killed is the next one.
      b.rope.reset(kept); b.pt = kept.length;
      Ed.registerBuffer(b); Ed.switchMajorMode(b, 'markdown-mode');
      Ed.makeLocal(b, 'agent-message-enabled'); b.locals!.set('agent-message-enabled', true);
    }
    const shown = Ed.windowList().find(w => w.buffer === b);
    const before = letters.get(b), from = shown && before ? before.from : E.sel;
    if (before && !l.start) before.from = from; else letters.set(b, { ...l, from });
    const w = shown ?? Ed.splitWindow(E.sel, 'below');
    if (!shown) { w.popup = true; Ed.setWindowBuffer(b, w); }
    Ed.selectWindow(w);
    if (E.evil) globalThis.EvilCore.enterInsert(b, 1, false);
    Ed.scheduleRender();
    return b;
  }
  Ed.blockingEditorPrimitive('agent-compose-send', '', 'Send the message written in the selected buffer to its agent: at once when a device key asked for it here with nothing changed since, else after a fresh y. Then its window closes, unless what is written there is no longer what was sent. Returns #(AGENT RECEIPT), of a fork (AGENT . PROBLEMS), the new session and which of its settings failed, of the task of a new agent the key of its start, or #f when declined.', async () => {
    const l = letter(), b = E.current, key = Ed.takeFreshKey(), frame = api().inFrame(), { ver, text: said } = b;
    const to = address(l), free = () => { if (sending.has(to)) signal('user-error', 'The message before this one is still on its way; nothing more was sent'); };
    free();
    if (!said.trim()) return signal('user-error', 'Nothing to send');
    const same = () => { frame(); free(); if (b.ver !== ver || letters.get(b) !== l) signal('user-error', 'The message changed; nothing was sent'); };
    if (key?.buffer !== b || key.ver !== ver) { if (!await Ed.yesOrNo(l.start ? `Start ${line(l.start.agent)} on ${line(l.start.host)} in ${line(l.start.cwd)}, ${l.start.mode === undefined ? 'with its own settings' : `mode ${line(l.start.mode)}`}, with this task?` : l.fork ? `Start a new session after ${cut(l.fork.after, 60)}?` : `Send this message to ${l.to.name}?`, same, true)) return false; same(); }
    // Its task is safe with the start: its line in the list says what comes of it.
    if (l.start) { letters.delete(b); leave(b, l); return begin({ ...l.start, text: said.trim() }); }
    sending.add(to);
    const reply = await (l.fork ? send('agent-fork', [mailbox(l.to), { node: l.fork.node, revision: l.fork.revision, text: said.trim() }]) : send('agent-message', [mailbox(l.to), said.trim()])).finally(() => { sending.delete(to); }) as Wire;
    // Meanwhile the text may have been changed, or its window closed and opened again: only what was sent goes.
    if (drafts.get(to) === said) drafts.delete(to);
    const now = [...letters].find(([, l]) => address(l) === to);
    if (now?.[0].text === said) { letters.delete(now[0]); leave(...now); }
    Ed.message((l.fork ? 'The new session started' : `Message to ${l.to.name} sent`) + (now && letters.has(now[0]) || drafts.has(to) ? '; what is written now is kept, not sent' : ''));
    if (!l.fork) return [l.to as unknown as SchemeValue, receipt(reply)];
    const session = object(reply.session) ? reply.session : {};
    return new L.Pair(agent(String(reply.observed), undefined, line(session.title) || said.trim().split('\n')[0]), L.listOf(objects(reply.configErrors).map(e => `${line(e.id)}: ${line(e.error)}`)));
  });
  L.D('agent-forking', 'AGENT', 'The keys of the entries of AGENT after which a new session would start whose first prompt is being written in a window.', ([x]: SchemeValue[]) => {
    const { id, agent } = agentOf(x), shown = new Set(Ed.allWindows().map(w => w.buffer));
    return L.listOf([...letters].filter(([b, { to }]) => shown.has(b) && to.id === id && to.agent === agent).flatMap(([, { fork }]) => fork ? [fork.node] : []));
  });
  L.D('agent-compose-drop', '', 'Drop the message written in the current buffer and close its window.', () => {
    const l = letter(), b = E.current;
    letters.delete(b); leave(b, l); return false;
  });
  const killed = Ed.hooks.bufferKilled;
  Ed.hooks.bufferKilled = b => {
    const l = letters.get(b);
    if (l) { letters.delete(b); if (b.text.trim()) drafts.set(address(l), b.text); }
    killed?.(b);
  };
}

L.D('json-lines-pretty', 'TEXT', 'TEXT, one JSON value to a line, with line breaks and indentation between its tokens and nothing else changed.', ([given]: SchemeValue[]) =>
  L.S.str(given, 'json-lines-pretty').split('\n').filter(l => l.trim()).map(l => {
    let out = '', depth = 0;
    const open = () => '\n' + '  '.repeat(depth), tokens = l.match(/"(?:[^"\\]|\\.)*"|[[\]{},:]|[^\s"[\]{},:]+|"/g) ?? [];
    tokens.forEach((t, i) => {
      if (t === '{' || t === '[') { depth++; out += tokens[i + 1] === '}' || tokens[i + 1] === ']' ? t : t + open(); }
      else if (t === '}' || t === ']') { depth = Math.max(0, depth - 1); out += tokens[i - 1] === '{' || tokens[i - 1] === '[' ? t : open() + t; }
      else out += t === ',' ? t + open() : t === ':' ? ': ' : t;
    });
    return out + '\n';
  }).join('\n'));
L.D('agent-tree-buffer', 'AGENT', 'A new buffer for the history of AGENT, in agent-tree-mode.', ([x]: SchemeValue[]) => {
  const b = Ed.getBufferCreate(String(L.call('generate-new-buffer-name', [`*Agent ${cut(agentOf(x).name, 60).trim()}*`])));
  return Ed.agentSurface.show(b, 'agent-tree-mode');
});
L.D('agent-context-buffer', '', 'The buffer *Agent Context*, emptied, in agent-context-mode.', () => {
  const b = Ed.getBufferCreate('*Agent Context*');
  b.rope.reset(''); b.pt = 0; return Ed.agentSurface.show(b, 'agent-context-mode');
});
Ed.modeParents.set('agent-tree-mode', 'special-mode');
Ed.MODE_NAMES['agent-tree-mode'] = 'Agent';
try { L.evalText("(require 'agent-tree)"); } catch (e) { Ed.message(`Error in agent-tree.scm: ${Ed.errorText(e)}`); }
};

/* ---------- the surface ---------- */
/* Rows of a history as a read-only buffer, for scm/agent-tree.scm and scm/prompt-window.scm, with a hub or without. */
globalThis.Ed.installAgentSurface = function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
if (Ed.agentSurface) return;
const { signal, intern } = L;
/* The buffer is a run of blocks, one to each entry shown. A drawing names every block in order and gives the lines of
   those that changed; the others keep their text, and with it point, marks and folds of the eye. */
interface Block { key: string; text: string; faces: { s: number; e: number; value: string }[]; motion: EdTextSpan[] }
interface Surface { blocks: Block[]; starts: number[]; status: string; own?: [string, string] }
const shown = new WeakMap<EdBuffer, Surface>();
const surface = (): Surface => shown.get(E.current) ?? signal('user-error', 'No agent\'s history here') as never;
function blockOf(key: string, lines: SchemeValue): Block {
  const faces: Block['faces'] = [], motion: EdTextSpan[] = [];
  let out = '';
  for (const l of L.arr(lines)) {
    for (const p of L.arr(l)) {
      const field = p instanceof L.Pair && !(p.cdr instanceof L.Sym) ? L.fnOrNull(p.cdr) : null;
      if (field) motion.push({ s: out.length, e: out.length + L.S.str((p as { car: SchemeValue }).car, 'agent-tree-draw!').length, value: field });
      const face = p instanceof L.Pair && p.cdr instanceof L.Sym ? p.cdr.name : '', s = L.S.str(p instanceof L.Pair ? p.car : p, 'agent-tree-draw!');
      if (face && !Ed.validTextFace(face) || s.includes('\n')) return signal('wrong-type-argument', 'A line is a list of strings without line breaks, (TEXT . FACE) and (TEXT . FIELD)', p) as never;
      if (face && s) faces.push({ s: out.length, e: out.length + s.length, value: face });
      out += s;
    }
    out += '\n';
  }
  return { key, text: out, faces, motion };
}
function blockAt(s: Surface, pos: number): number {
  let lo = 0, hi = s.starts.length;
  while (lo < hi) { const m = (lo + hi) >>> 1; if (s.starts[m] <= pos) lo = m + 1; else hi = m; }
  return lo - 1;
}
/* A position as its entry, the line of it and the column. */
function placeOf(s: Surface, pos: number) {
  const i = blockAt(s, pos);
  if (i < 0) return null;
  const before = s.blocks[i].text.slice(0, pos - s.starts[i]), row = before.split('\n').length - 1;
  return { key: s.blocks[i].key, row, column: before.length - before.lastIndexOf('\n') - 1 };
}
function positionOf(block: Block, start: number, row: number, column: number) {
  const lines = block.text.split('\n'), at = Math.min(row, lines.length - 2);
  let pos = start;
  for (let i = 0; i < at; i++) pos += lines[i].length + 1;
  return pos + Math.min(column, lines[at].length);
}
L.D('agent-tree-draw!', 'BLOCKS', 'Make the current agent buffer show BLOCKS, a list of (KEY . LINES) with distinct KEYs. LINES is a list of lines, each a list of strings, (TEXT . FACE) and (TEXT . FIELD), FIELD a procedure that paints TEXT as motion-put! says and is as wide, or #f to keep what the block shows. Only blocks that differ are written; every point and window start stays on the line of its block. Returns how many blocks were written.', ([given]: SchemeValue[]) => {
  const b = E.current, s = surface(), old = new Map(s.blocks.map((x, i) => [x.key, i])), ops: EdEditOp[] = [];
  const blocks = L.arr(given).map(x => {
    if (!(x instanceof L.Pair)) return signal('wrong-type-argument', 'A block is (KEY . LINES)', x) as never;
    const key = L.S.str(x.car, 'agent-tree-draw!'), i = old.get(key);
    if (x.cdr !== false) return blockOf(key, x.cdr);
    return i === undefined ? signal('user-error', 'A new block needs its lines', key) as never : s.blocks[i];
  });
  const windows = Ed.allWindows().filter(w => w.buffer === b), point = placeOf(s, b.pt);
  const places = windows.map(w => ({ w, pt: placeOf(s, w.pt), start: placeOf(s, w.start) }));
  let at = 0, pos = 0, written = 0;
  const drop = (to: number) => { let n = 0; for (; at < to; at++) n += s.blocks[at].text.length; if (n) ops.push([pos, n, '']); };
  for (const x of blocks) {
    const i = old.get(x.key);
    if (i !== undefined && i >= at) {
      drop(i); at++;
      const was = s.blocks[i];
      if (was !== x && (was.text !== x.text || JSON.stringify(was.faces) !== JSON.stringify(x.faces) || was.motion.length !== x.motion.length || was.motion.some((m, k) => m.s !== x.motion[k].s || m.value !== x.motion[k].value))) {
        written++;
        let head = 0, tail = 0;
        const most = Math.min(was.text.length, x.text.length);
        while (head < most && was.text[head] === x.text[head]) head++;
        while (tail < most - head && was.text[was.text.length - 1 - tail] === x.text[x.text.length - 1 - tail]) tail++;
        if (/[\udc00-\udfff]/.test(was.text[head] ?? '') || /[\udc00-\udfff]/.test(x.text[head] ?? '') || /[\udc00-\udfff]/.test(x.text[x.text.length - tail] ?? '')) head = tail = 0;
        if (was.text !== x.text) ops.push([pos + head, was.text.length - head - tail, x.text.slice(head, x.text.length - tail)]);
      }
    } else { ops.push([pos, 0, x.text]); written++; }
    pos += x.text.length;
  }
  drop(s.blocks.length);
  if (ops.length) Ed.applyOps(b, ops, 'server');
  s.blocks = blocks; s.starts = [];
  const index = new Map<string, number>(), faces: Block['faces'] = [], motion: EdTextSpan[] = [];
  let start = 0;
  blocks.forEach((x, i) => {
    index.set(x.key, i); s.starts.push(start);
    for (const f of x.faces) faces.push({ s: start + f.s, e: start + f.e, value: f.value });
    for (const m of x.motion) motion.push({ s: start + m.s, e: start + m.e, value: m.value });
    start += x.text.length;
  });
  for (const [name, spans] of [['face', faces], ['motion', motion]] as const) if (spans.length) (b.textProperties ??= new Map()).set(name, spans); else b.textProperties?.delete(name);
  b.textFaceTick = (b.textFaceTick ?? 0) + 1;
  const back = (p: ReturnType<typeof placeOf>, now: number) => {
    const i = p ? index.get(p.key) : undefined;
    return p && i !== undefined ? positionOf(blocks[i], s.starts[i], p.row, p.column) : now;
  };
  b.pt = back(point, b.pt);
  for (const p of places) { p.w.pt = back(p.pt, p.w.pt); p.w.start = back(p.start, p.w.start); }
  b.modified = false; Ed.clearUndo(b); Ed.scheduleRender();
  return written;
});
L.D('agent-tree-key', '[POSITION]', 'The KEY of the block at POSITION, or at point, in the current agent buffer; #f when it shows none.', ([p]: SchemeValue[]) => {
  const s = surface(), i = blockAt(s, L.absent(p) || p === false ? E.current.pt : (p as number) - 1);
  return i < 0 ? false : s.blocks[i].key;
});
L.D('agent-tree-span', 'KEY', 'Where the block KEY begins and the next one does, as (START . END), or #f.', ([key]: SchemeValue[]) => {
  const s = surface(), i = s.blocks.findIndex(x => x.key === key);
  return i < 0 ? false : new L.Pair(s.starts[i] + 1, s.starts[i] + s.blocks[i].text.length + 1);
});
L.D('agent-tree-columns', '', 'How many columns the window that shows the current buffer has for text.', () => {
  const w = E.sel?.buffer === E.current ? E.sel : Ed.allWindows().find(w => w.buffer === E.current);
  return w && Ed.display.textColumns(w) || 80;
});
L.D('agent-tree-rows', '', 'How many rows the window that shows the current buffer has for text, 0 without one.', () => {
  const w = windowOf(E.current); return w ? Ed.display.textRoom(w).rows : 0;
});
L.D('agent-clip', 'TEXT COLUMNS', 'The line TEXT at most COLUMNS wide, cut with an ellipsis.', ([text, columns]: SchemeValue[]) => Ed.display.clip(L.S.str(text, 'agent-clip'), L.S.num(columns, 'agent-clip')));
/* TEXT as lines of (CHARACTER, FACE), its Markdown read by the editor's own lexer and its marks taken away. */
type Inked = { ch: string; face: string }[];
function inked(given: string): Inked[] {
  const b = Ed.newFileBuffer(' *prose*');
  b.rope.reset(given); b.mode = 'markdown-mode'; b.pt = given.length;
  const lexed = given ? Ed.hooks.lexSeg?.(b, 0, given.length, given) as { cls: Uint8Array; names: string[] } | null : null;
  const face = (i: number) => lexed?.names[lexed.cls[i]] ?? '';
  const lines: Inked[] = [];
  let pos = 0;
  for (const whole of given.split('\n')) {
    const out: Inked = [], quote = /^\s*>/.test(whole), heading = /^#{1,6}\s/.test(whole);
    const fence = whole !== '' && face(pos + whole.length - 1) === 'markdown-fence';
    for (let i = 0; i < whole.length;) {
      const ch = String.fromCodePoint(whole.codePointAt(i)!), f = face(pos + i), at = i;
      i += ch.length;
      if (f === 'markdown-markup') {
        if (quote && ch === '>') { out.push({ ch: '▎', face: 'dired-dim' }); continue; }
        if (heading && !out.length && (ch === '#' || ch === ' ')) continue;
        if ('*_~`'.includes(ch)) continue;
        // [text](address) keeps its text; [[ and ]] stay, as a shell has them too.
        if (ch === '[' && face(pos + i) !== 'markdown-markup' && face(pos + at - 1) !== 'markdown-markup') continue;
        if (ch === ']' && whole[i] === '(') { const close = whole.indexOf(')', i); if (close > 0) { i = close + 1; continue; } }
        out.push({ ch, face: 'dired-dim' }); continue;
      }
      if (heading && !out.length && ch === ' ') continue;
      if (f === 'markdown-list' && '-*+'.includes(ch)) { out.push({ ch: '•', face: 'dired-dim' }); continue; }
      out.push({ ch, face: /^markdown-(?:block-ref|anchor|tag|field-key|task)/.test(f) ? '' : f });
    }
    pos += whole.length + 1;
    if (!fence) lines.push(out);
  }
  return lines;
}
L.D('agent-prose', 'TEXT COLUMNS [PLAIN?]', 'TEXT as a list of lines at most COLUMNS wide, broken at spaces where there are any, each a list of strings and (TEXT . FACE). Its Markdown is shown as what it means, without its marks; with PLAIN? the text is taken as it is. A line keeps its own indentation.', ([given, columns, plain]: SchemeValue[]) => {
  const most = Math.max(10, Math.floor(columns as number)), out: SchemeValue[] = [], said = L.S.str(given, 'agent-prose').replace(/\t/g, '    ');
  const emit = (line: Inked) => {
    const pieces: SchemeValue[] = [];
    for (let i = 0; i < line.length;) {
      let s = '', j = i;
      for (; j < line.length && line[j].face === line[i].face; j++) s += line[j].ch;
      pieces.push(line[i].face ? new L.Pair(s, intern(line[i].face)) : s); i = j;
    }
    out.push(L.listOf(pieces));
  };
  for (const whole of L.absent(plain) || plain === false ? inked(said) : said.split('\n').map(l => [...l].map(ch => ({ ch, face: '' })))) {
    let hang = 0;
    while (hang < whole.length && whole[hang].ch === ' ' && hang < most / 2) hang++;
    const item = /^(?:•|▎|\d+[.)]) */u.exec(whole.slice(hang, hang + 8).map(c => c.ch).join(''));
    // Always room for a wide character after it, so every line takes some of the text.
    const lead = Array.from({ length: Math.min(most - 4, hang + (item ? [...item[0]].length : 0)) }, () => ({ ch: ' ', face: '' }));
    let from = 0, end = whole.length;
    while (end && whole[end - 1].ch === ' ') end--;
    for (;;) {
      const before = from ? lead : [], first = from || lead.length;
      let width = before.length, at = from, space = -1;
      for (; at < end; at++) {
        const w = Ed.display.charWidth(whole[at].ch.codePointAt(0)!);
        if (width + w > most) break;
        if (whole[at].ch === ' ' && at > first) space = at;
        width += w;
      }
      if (at >= end) { emit([...before, ...whole.slice(from, end)]); break; }
      const cut = whole[at].ch === ' ' || space < 0 ? at : space;
      emit([...before, ...whole.slice(from, cut)]);
      from = cut; while (from < end && whole[from].ch === ' ') from++;
    }
  }
  return L.listOf(out);
});
/* Point and the view of a buffer that need not be in the selected window; its lines are never wrapped. */
function look(at: number, first: number | null) {
  const b = E.current, w = windowOf(b);
  b.pt = at;
  if (!w) return;
  w.pt = at;
  if (first !== null) w.start = b.rope.lineStart(Math.max(1, first));
  Ed.scheduleRender();
}
const windowOf = (b: EdBuffer) => E.sel?.buffer === b ? E.sel : Ed.allWindows().find(w => w.buffer === b);
const lineOf = (b: EdBuffer, p: number) => Ed.lineNo(b.rope, p);
const lastStart = (b: EdBuffer, w: EdWindow) => Math.max(1, lineOf(b, b.rope.length) - w.rows);
/* The lines the block KEY stands on, without the empty ones after it. */
function linesOf(key: SchemeValue): [number, number] | null {
  const s = surface(), i = s.blocks.findIndex(x => x.key === key);
  if (i < 0) return null;
  const from = lineOf(E.current, s.starts[i]);
  return [from, from + s.blocks[i].text.trimEnd().split('\n').length - 1];
}
L.D('agent-surface-show!', 'KEY', 'Put point on the block KEY, and scroll if not all of it is in view: then it begins on the second row, or lower at the end. No rows are left empty below the last block while there are others above.', ([key]: SchemeValue[]) => {
  const at = linesOf(key), b = E.current, w = windowOf(b);
  if (!at) return false;
  const top = w ? lineOf(b, w.start) : 1;
  look(b.rope.lineStart(at[0]), w && (at[0] < top || at[1] >= top + w.rows || top > lastStart(b, w)) ? Math.min(at[0] - 1, lastStart(b, w)) : null);
  return true;
});
L.D('agent-surface-hidden', 'KEY', 'How many lines of the block KEY stand above and below the view, as (ABOVE . BELOW).', ([key]: SchemeValue[]) => {
  const at = linesOf(key), b = E.current, w = windowOf(b), top = w ? lineOf(b, w.start) : 1;
  return at && w ? new L.Pair(Math.max(0, top - at[0]), Math.max(0, at[1] - (top + w.rows - 1))) : new L.Pair(0, 0);
});
L.D('agent-surface-scroll!', 'PAGES', 'Scroll by PAGES of the window, two rows less, and put point on the first block that begins in view. Return whether there was more to scroll to.', ([n]: SchemeValue[]) => {
  const s = surface(), b = E.current, w = windowOf(b);
  if (!w) return false;
  const top = lineOf(b, w.start), to = Math.max(1, Math.min(lastStart(b, w), top + Math.round((n as number) * Math.max(1, w.rows - 2))));
  if (to === top) return false;
  const start = b.rope.lineStart(to), end = b.rope.lineStart(Math.min(lineOf(b, b.rope.length), to + w.rows));
  look(s.starts.find(p => p >= start && p < end) ?? start, to);
  return true;
});
L.D('agent-surface-title!', 'TITLE HINT', 'Let the mode line of the current agent buffer be TITLE and, quietly, HINT.', ([title, hint]: SchemeValue[]) => {
  surface().own = [L.S.str(title, 'agent-surface-title!'), L.S.str(hint, 'agent-surface-title!')]; Ed.scheduleRender(); return false;
});
L.D('agent-surface', 'NAME MODE', 'The buffer NAME, new, for blocks to be shown in, in MODE.', ([name, mode]: SchemeValue[]) =>
  Ed.agentSurface.show(Ed.getBufferCreate(String(L.call('generate-new-buffer-name', [name]))), L.S.sym(mode).name));
L.D('agent-tree-status!', 'TEXT', 'Show TEXT in the mode line of the current agent buffer.', ([given]: SchemeValue[]) => {
  surface().status = Ed.display.cut(L.S.str(given, 'agent-tree-status!').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim(), 512); Ed.scheduleRender(); return false;
});
const said = Ed.hooks.modeStatus;
Ed.hooks.modeStatus = (b, frame) => [said?.(b, frame), shown.get(b)?.status].filter(Boolean).join(' · ');
const line = Ed.hooks.modeLine;
Ed.hooks.modeLine = b => shown.get(b)?.own ?? line?.(b);
Ed.agentSurface = { show(b, mode) {
  Ed.switchMajorMode(b, mode); b.readOnly = true; b.evilState = 'normal';
  shown.set(b, { blocks: [], starts: [], status: '' }); return b as unknown as SchemeValue;
}, key(b, pos) {
  const s = shown.get(b), i = s ? blockAt(s, pos) : -1;
  return i < 0 ? undefined : s!.blocks[i].key;
} };
};
