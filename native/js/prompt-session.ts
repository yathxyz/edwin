/* The conversation around a prompt: Claude Code and omp start this program as the editor of the prompt being written, so
   the session is found from the processes above this one, and read from its own file, the end first. Every frame is a
   process of its own, so two prompts written at once keep their conversations apart. For scm/prompt-window.scm. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, H = globalThis.EdHost, { signal, intern } = L;
/* What the reader keeps of a record; AT is a time in milliseconds, O the byte its line begins at and N how long that is. */
type Row = { o: number; at: number; k: 'you'; text: string; up?: number }
  | { o: number; at: number; k: 'other' | 'said' | 'stopped' | 'compacted'; text: string }
  | { o: number; at: number; k: 'call'; id: string; name: string; text: string; does: string; path: string; n: number }
  | { o: number; at: number; k: 'result'; id: string; error: string | false; n: number };
type Call = Extract<Row, { k: 'call' }>;
interface Parsed { rows: Row[]; wants: [number, string][]; found: [string, number][] }
/* A session. ROWS are those from byte FROM up to END, and WANTS the prompts whose parent stands before FROM. */
interface Session { harness: string; id: string; cwd: string; path: string; rows: Row[]; from: number; end: number; identity: string; wants: Map<string, number[]>; busy: Promise<unknown> | null; turns: Turn[] | null; __print(): string }
interface Turn { key: number; at: number; text: string | false; rows: Row[] }

/* ---------- a part of the file, on a worker ---------- */
/* Whole lines of a Claude Code or omp session as rows. WANTED are ids to look for: a prompt that does not follow what
   stands before it was written after going back, and what it left behind is no part of the conversation. */
function parse({ bytes, start, wanted, cwd }: { bytes: Uint8Array; start: number; wanted: string[]; cwd: string }): Parsed {
  if (!globalThis.EdFileCodec) installFileCodec();
  type Wire = Record<string, any>; // any: JSON of another program, looked at field by field
  const rows: Row[] = [], wants: [number, string][] = [], found: [string, number][] = [];
  const ids = new Map<string, number>(), looked = new Set(wanted);
  let recent = new Set<string>();
  const one = (s: unknown) => { for (const l of String(s ?? '').split('\n')) if (l.trim()) return l.trim().slice(0, 400); return ''; };
  const near = (p: string) => (cwd && p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p);
  const between = (s: string, tag: string) => new RegExp(`<${tag}>([^]*?)</${tag}>`).exec(s)?.[1].trim();
  const plain = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const SAYS: [RegExp, string[]][] = [
    [/^(?:read|write|edit|multiedit|notebookedit|apply_patch)$/, ['file_path', 'path', 'notebook_path']],
    [/^(?:grep|glob|find|websearch|web_search|toolsearch)$/, ['pattern', 'query']], [/^webfetch$/, ['url']], [/^sendmessage$/, ['summary', 'message']],
    [/./, ['description', 'i', 'title', 'summary', 'command', 'query', 'pattern', 'url', 'file_path', 'path', 'message', 'prompt', 'skill', 'name', 'code']]];
  const DOES: [RegExp, string][] = [[/^(?:bash|eval|monitor|powershell)$/, 'run'], [/^(?:write|edit|multiedit|notebookedit|apply_patch)$/, 'edit'], [/^(?:agent|task|workflow)$/, 'helper']];
  const output = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p?.text ?? '').join('\n') : '';
  // What stands under the user's name is theirs, another agent's, a notice, or the harness's own words, which are left out.
  const speaker = (row: Wire, source: Wire): string => {
    const m = row.message ?? {}, kind = source.origin?.kind;
    if (kind) return kind === 'human' ? 'you' : kind === 'task-notification' || kind === 'peer' || kind === 'coordinator' ? 'other' : '';
    return source.isMeta === true || row.isCompactSummary === true ? '' : m.attribution === 'agent' ? 'other' : 'you';
  };
  const heard = (o: number, at: number, row: Wire, source: Wire, content: unknown): Row | null => {
    let text = (typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text).join('\n') : '')
      .replace(/<system-reminder>[^]*?<\/system-reminder>/g, '').trim();
    const who = speaker(row, source), images = Array.isArray(content) ? content.filter(p => p?.type === 'image').length : 0;
    if (!who || !text && !images) return null;
    if (/^\[Request interrupted by user/.test(text)) return { o, at, k: 'stopped', text: '' };
    if (who === 'other' || /^<task-notification>/.test(text)) return { o, at, k: 'other', text: one(plain(between(text, 'summary') ?? '') || source.origin?.body || text) };
    if (/^<(?:local-command|bash-std)/.test(text)) return null;
    if (/^<command-/.test(text)) text = `${between(text, 'command-name') ?? ''} ${between(text, 'command-args') ?? ''}`.trim();
    else if (/^<bash-input>/.test(text)) text = `! ${between(text, 'bash-input') ?? ''}`;
    return { o, at, k: 'you', text: (text || (images === 1 ? '[a picture]' : `[${images} pictures]`)).slice(0, 65536) };
  };
  const read = (o: number, n: number, line: string) => {
    if (!line || /^\{"type":"(?:api-|file-history|queue-operation)/.test(line)) return;
    const row: Wire = JSON.parse(line);
    if (!row || typeof row !== 'object' || row.isSidechain === true) return;
    const id = row.uuid ?? row.id, parent = row.parentUuid ?? row.parentId, at = Date.parse(row.timestamp) || 0, m = row.message ?? {};
    const you = (x: Row | null) => {
      if (!x) return;
      if (x.k === 'you' && typeof parent === 'string' && row.type !== 'attachment' && !recent.has(parent)) {
        x.up = ids.get(parent);
        if (x.up === undefined) wants.push([o, parent]);
      }
      if (x.k === 'you') recent = new Set();
      rows.push(x);
    };
    if (row.type === 'attachment') { if (row.attachment?.type === 'queued_command') you(heard(o, at, {}, row.attachment, row.attachment.prompt)); }
    else if (row.type === 'system' && row.subtype === 'compact_boundary' || row.type === 'compaction') rows.push({ o, at, k: 'compacted', text: '' });
    else if ((row.type === 'user' || row.type === 'message') && m.role === 'user') {
      const parts: Wire[] = Array.isArray(m.content) ? m.content : [];
      for (const p of parts) if (p?.type === 'tool_result') rows.push({ o, at, k: 'result', id: String(p.tool_use_id), error: p.is_error === true && (one(output(p.content)) || 'Failed'), n });
      if (!parts.length || parts.some(p => p?.type !== 'tool_result')) you(heard(o, at, row, row, m.content));
    } else if (m.role === 'toolResult') rows.push({ o, at, k: 'result', id: String(m.toolCallId), error: m.isError === true && (one(output(m.content)) || 'Failed'), n });
    else if (m.role === 'assistant') {
      let some = false;
      for (const p of typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : []) {
        if (p?.type === 'text' && p.text?.trim()) { rows.push({ o, at, k: 'said', text: p.text.trim() }); some = true; }
        if (p?.type !== 'tool_use' && p?.type !== 'toolCall') continue;
        const input: Wire = p.input ?? p.arguments ?? {}, name = String(p.name ?? 'Tool'), low = name.toLowerCase();
        some = true;
        // A plan is what the agent has to say, though it hands it in as a call.
        if (low === 'exitplanmode' && typeof input.plan === 'string') { rows.push({ o, at, k: 'said', text: input.plan.trim() }); continue; }
        const says = SAYS.filter(([re]) => re.test(low)).flatMap(([, f]) => f).map(f => one(typeof input[f] === 'string' ? input[f] : '')).find(Boolean) ?? one(input.questions?.[0]?.question);
        const path = input.file_path ?? input.path ?? input.notebook_path;
        rows.push({ o, at, k: 'call', id: String(p.id), name, text: near(says), does: DOES.find(([re]) => re.test(low))?.[1] ?? 'other', path: typeof path === 'string' ? path : '', n });
      }
      if (!some && m.stopReason === 'error') rows.push({ o, at, k: 'said', text: one(m.errorMessage) || 'The model answered with an error' });
    }
    if (typeof id === 'string') { ids.set(id, o); recent.add(id); if (looked.has(id)) found.push([id, o]); }
  };
  const lines = globalThis.EdFileCodec.decode(bytes).text.split('\n');
  let at = 0;
  for (const line of lines) {
    const end = bytes.indexOf(10, at), next = end < 0 ? bytes.length : end + 1;
    // A record that is not what it should be is passed over alone.
    try { read(start + at, next - at, line); } catch { /* the next one */ }
    at = next;
  }
  return { rows, wants, found };
}
const installFileCodec = globalThis.EdFileCodec.install;
let ready = false;
function parsing(s: Session, bytes: Uint8Array, start: number): Promise<Parsed> {
  if (!ready) { globalThis.EdPool.define('prompt-session', parse as EdPoolJobFn, [installFileCodec]); ready = true; }
  const own = bytes.slice();
  return globalThis.EdPool.run<Parsed>('prompt-session', { bytes: own, start, wanted: [...s.wants.keys()], cwd: s.cwd },
    { priority: 'ui', transfer: [own.buffer], timeout: globalThis.EdPool.JOB_LIMIT, fallback: 'local' });
}

/* ---------- reading the file ---------- */
const PART = 1 << 20, MOST = 32 << 20;
function took(s: Session, part: EdFileLines, p: Parsed, earlier: boolean) {
  for (const [id, o] of p.found) { for (const at of s.wants.get(id) ?? []) { const r = s.rows.find(r => r.o === at && r.k === 'you'); if (r?.k === 'you') r.up = o; } s.wants.delete(id); }
  for (const [o, id] of p.wants) s.wants.set(id, [...s.wants.get(id) ?? [], o]);
  s.rows = earlier ? [...p.rows, ...s.rows] : [...s.rows, ...p.rows];
  if (earlier) s.from = part.start; else s.end = part.end;
  s.turns = null;
}
const read = (s: Session, limit: number, from: number) => H.files!.readRegularLines!(s.path, limit, from);
/* The part before the one held, or at first the end, at least SIZE bytes; false when there is none. */
async function readEarlier(s: Session, size: number): Promise<boolean> {
  if (!s.path || s.from === 0) return false;
  const first = s.from < 0;
  for (let n = size; ; n = Math.min(MOST, n * 4)) {
    let to = s.from;
    if (first) { const end = await read(s, 1, 0); if (!end) return false; to = end.size; s.identity = end.identity; }
    const from = Math.max(0, to - n), part = await read(s, to - from, from);
    if (!part || part.identity !== s.identity) return replaced(s);
    if (part.end <= part.start && from > 0) {
      // One record fills it all: past the most that is read at once it is passed over.
      if (n < MOST) continue;
      s.from = from; if (first) s.end = to; return true;
    }
    if (first) s.end = part.end;
    took(s, part, await parsing(s, part.bytes, part.start), true);
    return true;
  }
}
function replaced(s: Session): never {
  s.rows = []; s.from = s.end = -1; s.wants.clear(); s.turns = null;
  return signal('user-error', 'The session was replaced by another; ask again') as never;
}
/* What was written since the end was read. */
async function readLater(s: Session): Promise<boolean> {
  if (s.from < 0) return readEarlier(s, PART);
  const after = Math.max(0, s.end - 1), part = await read(s, MOST, after);
  if (!part || part.identity !== s.identity || part.size < s.end) return replaced(s);
  if (part.end <= part.start) {
    if (part.size - after <= MOST) return false;
    // One record is longer than the most that is read at once: it is passed over.
    s.end = after + MOST; return readLater(s);
  }
  const p = await parsing(s, part.bytes, part.start);
  // What the first prompt of it follows is held already, though its id is not.
  took(s, part, { ...p, wants: [] }, false);
  return true;
}

/* ---------- the conversation ---------- */
/* What was said to the agent and what it did then: a turn begins with a prompt, a run within it with any message. */
function turnsOf(s: Session): Turn[] {
  if (s.turns) return s.turns;
  const gone: [number, number][] = [], you = s.rows.filter(r => r.k === 'you');
  for (const r of you) if (r.k === 'you' && r.up !== undefined) { const first = you.find(x => x.o > r.up!); if (first && first.o < r.o) gone.push([first.o, r.o]); }
  const out: Turn[] = [];
  let g = 0;
  gone.sort((a, b) => a[0] - b[0]);
  for (const r of s.rows) {
    while (g < gone.length && r.o >= gone[g][1]) g++;
    if (gone.slice(g).some(([a, b]) => r.o >= a && r.o < b)) continue;
    if (r.k === 'you') out.push({ key: r.o, at: r.at, text: r.text, rows: [] });
    else {
      if (!out.length) out.push({ key: r.o, at: r.at, text: false, rows: [] });
      out[out.length - 1].rows.push(r);
    }
  }
  return s.turns = out;
}
interface Answer { key: number; at: number; text: string; turn: Turn; working: boolean }
/* What the agent ended a run with; where the last run has not ended, the last it said. */
function answersOf(s: Session): Answer[] {
  const out: Answer[] = [];
  const turns = turnsOf(s);
  turns.forEach((turn, i) => {
    let said: Row[] = [], before: Row | null = null;
    const ends = (working: boolean) => {
      const last = said.length ? said : before && working ? [before] : [];
      if (last.length) out.push({ key: last[0].o, at: last[last.length - 1].at, text: last.map(r => (r as { text: string }).text).join('\n\n'), turn, working: working && !said.length });
      said = []; before = null;
    };
    for (const r of turn.rows) {
      if (r.k === 'said') said.push(r);
      else if (r.k === 'call') { before = said[said.length - 1] ?? before; said = []; }
      else if (r.k === 'other' || r.k === 'stopped') ends(false);
    }
    ends(i === turns.length - 1);
  });
  return out;
}
const failed = (t: Turn) => t.rows.filter(r => r.k === 'result' && r.error !== false).length;
const count = (t: Turn, does: string) => t.rows.filter(r => r.k === 'call' && r.does === does);

/* ---------- finding the session ---------- */
interface Process { pid: number; parent: number; tty: number; started: string; name: string }
function processOf(pid: number | string): Process | null {
  const stat = H.files!.readRegular(`/proc/${pid}/stat`, 4096), close = stat?.lastIndexOf(')') ?? -1;
  if (close < 0) return null;
  const f = stat!.slice(close + 2).split(' ');
  return { pid: +stat!.slice(0, stat!.indexOf(' ')), parent: +f[1], tty: +f[4], started: f[19], name: stat!.slice(stat!.indexOf('(') + 1, close) };
}
const attempt = <T>(f: () => T): T | null => { try { return f(); } catch { return null; } };
const names = (dir: string) => attempt(() => H.files!.tree!.names(dir)) ?? [];
function claudeSession(p: Process, home: string): Session | null {
  const dir = globalThis.EdNativeHost.env('CLAUDE_CONFIG_DIR') || home + '/.claude';
  const it = attempt(() => JSON.parse(H.files!.readRegular(`${dir}/sessions/${p.pid}.json`, 1 << 20) ?? 'null'));
  // A file left by a process that had this number before is not about this one.
  if (typeof it?.sessionId !== 'string' || !/^[\w-]+$/.test(it.sessionId) || it.procStart !== p.started) return null;
  const cwd = typeof it.cwd === 'string' ? it.cwd : '', at = (slug: string) => `${dir}/projects/${slug}/${it.sessionId}.jsonl`;
  const own = at(cwd.replace(/[^a-zA-Z0-9]/g, '-')), path = H.files!.exists(own) ? own : names(dir + '/projects').map(at).find(f => H.files!.exists(f));
  return session('Claude Code', it.sessionId, cwd, path ?? '');
}
const OMP = /\/sessions\/[^/]+\/[^/]+_[\w-]+\.jsonl$/;
const ompId = (path: string) => path.slice(path.lastIndexOf('_') + 1, -'.jsonl'.length);
function ompSession(p: Process, home: string): Session | null {
  if (p.name !== 'omp') return null;
  const fds = `/proc/${p.pid}/fd`;
  // omp keeps its session open while it writes to it; what it opened for a helper lies a directory deeper.
  const open = names(fds).map(fd => attempt(() => H.files!.truename(`${fds}/${fd}`)) ?? '').find(f => OMP.test(f));
  if (open) return session('omp', ompId(open), '', open);
  // Before it has written anything it is known from the note it keeps for its terminal, /dev/pts/N.
  const pts = p.tty & 0xff | p.tty >>> 12 & 0xfff00, note = attempt(() => H.files!.readRegular(`${home}/.omp/agent/terminal-sessions/pts-${pts}`, 65536));
  const [cwd, path] = note?.split('\n') ?? [];
  const here = attempt(() => H.files!.truename(`/proc/${p.pid}/cwd`));
  const own = path && cwd === here && OMP.test(path) && H.files!.exists(path) ? path : '';
  return session('omp', ompId(own), '', own);
}
const sessions = new WeakSet<object>();
function session(harness: string, id: string, cwd: string, path: string): Session {
  const s: Session = { harness, id, cwd, path, rows: [], from: -1, end: -1, identity: '', wants: new Map(), busy: null, turns: null, __print: () => '#<prompt-session>' };
  sessions.add(s); return s;
}
function find(): Session | null {
  if (!H.files?.readRegularLines) return null;
  const home = H.dirs!.home;
  for (let p = attempt(() => processOf('self')), i = 0; p && i < 16; i++) {
    p = p.parent > 1 ? attempt(() => processOf(p!.parent)) : null;
    const s = p && (claudeSession(p, home) ?? ompSession(p, home));
    if (s) return s;
  }
  return null;
}

/* ---------- for Scheme ---------- */
const sessionOf = (x: SchemeValue): Session => sessions.has(x as object) ? x as unknown as Session : signal('wrong-type-argument', 'Expected a prompt session', x) as never;
const turnOf = (s: Session, key: SchemeValue): Turn => turnsOf(s).find(t => t.key === key) ?? signal('user-error', 'No such prompt in this session') as never;
const time = (n: number): SchemeValue => n || false;
L.D('prompt-session', '', 'The Claude Code or omp session this program was started from to edit a prompt, or #f.', () => find() as unknown as SchemeValue ?? false);
L.D('prompt-session-harness', 'SESSION', 'Whose session it is: Claude Code or omp.', ([x]: SchemeValue[]) => sessionOf(x).harness);
L.D('prompt-session-agent', 'SESSION', 'SESSION as an agent of Workbench, for agent-tree-open, or #f where no Workbench is set up or SESSION has not begun.', ([x]: SchemeValue[]) => {
  const s = sessionOf(x), host = H.files!.readRegular('/proc/sys/kernel/hostname', 256)?.trim();
  // The name Workbench gives a session it learns of from its files (observed/mod.rs there, id_of).
  return s.id && Ed.workbenchAgent ? Ed.workbenchAgent('o_' + globalThis.__n.aiSha256(`${host}/${s.harness === 'omp' ? 'omp' : 'claude'}/${s.id}`).slice(0, 16), s.harness) : false;
});
L.D('prompt-session-whole?', 'SESSION', 'Whether SESSION is read from its beginning.', ([x]: SchemeValue[]) => { const s = sessionOf(x); return !s.path || s.from === 0; });
L.D('prompt-session-read-later', 'SESSION WHAT FN', 'Read more of SESSION without waiting: with WHAT the symbol earlier the part before what is held, at first the end; with later what was written since. FN then gets #t, #f when there is nothing more, or a string saying what went wrong.', ([x, what, fn]: SchemeValue[]) => {
  const s = sessionOf(x), give = L.toFn(fn), later = what === intern('later');
  void (async () => {
    while (s.busy) await s.busy;
    let answer: SchemeValue;
    const work = later ? readLater(s) : readEarlier(s, s.from < 0 ? PART : 8 * PART);
    s.busy = work.then(() => {}, () => {});
    try { answer = await work; } catch (e) { answer = Ed.errorText(e) || 'The session could not be read'; }
    s.busy = null;
    const tell = () => { L.apply(give, [answer]); };
    if (Ed.E.mini) Ed.runCallback(tell); else Ed.deferCommand(() => { Ed.runTimer(tell); });
  })();
  return false;
});
L.D('prompt-session-answers', 'SESSION', 'What the agent ended each run with, as far as SESSION is read, oldest first: a vector of #(KEY AT TEXT TURN WORKING?), TURN the key of the prompt it belongs to and WORKING? whether the agent has not ended there.', ([x]: SchemeValue[]) =>
  answersOf(sessionOf(x)).map(a => [a.key, time(a.at), a.text, a.turn.key, a.working] as SchemeValue));
L.D('prompt-session-turns', 'SESSION', 'The prompts of SESSION as far as it is read, oldest first: a vector of #(KEY AT TEXT TOOK ANSWER FAILED CHANGED RAN HELPERS). TEXT is #f where the reading began within a turn, TOOK in milliseconds, ANSWER the last thing the agent said, the others counts.', ([x]: SchemeValue[]) =>
  turnsOf(sessionOf(x)).map(t => {
    const said = t.rows.findLast(r => r.k === 'said'), last = t.rows[t.rows.length - 1];
    return [t.key, time(t.at), t.text, last && t.at && last.at > t.at ? last.at - t.at : false, said?.k === 'said' ? said.text : false,
      failed(t), new Set(count(t, 'edit').map(r => (r as Call).path)).size, count(t, 'run').length, count(t, 'helper').length] as SchemeValue;
  }));
L.D('prompt-session-matches', 'SESSION QUERY', 'The prompts of SESSION in which, or in what followed them, every word of QUERY stands, whatever its case: a list of (KEY . LINE), LINE the first line but the prompt’s own that has the first word, or #f.', ([x, query]: SchemeValue[]) => {
  const words = L.S.str(query, 'prompt-session-matches').toLowerCase().split(/\s+/).filter(Boolean), out: SchemeValue[] = [];
  for (const t of turnsOf(sessionOf(x))) {
    const said = t.rows.map(r => r.k === 'result' ? r.error || '' : r.k === 'call' ? `${r.name} ${r.text}` : r.text), all = [t.text || '', ...said].join('\n').toLowerCase();
    if (!words.every(w => all.includes(w))) continue;
    const line = (t.text || '').toLowerCase().includes(words[0] ?? '') ? undefined : said.flatMap(s => s.split('\n')).find(l => l.toLowerCase().includes(words[0]));
    out.push(new L.Pair(t.key, line?.trim() || false));
  }
  return L.listOf(out);
});
L.D('prompt-session-steps', 'SESSION KEY', 'What came after the prompt KEY of SESSION: a vector of #(ROW KIND TEXT AT NAME ERROR), KIND said, call, other, stopped or compacted; NAME is the tool of a call and ERROR its failure in a line, or #f, or running.', ([x, key]: SchemeValue[]) => {
  const s = sessionOf(x), t = turnOf(s, key), done = new Map<string, Extract<Row, { k: 'result' }>>();
  for (const r of t.rows) if (r.k === 'result') done.set(r.id, r);
  return t.rows.flatMap((r, i): SchemeValue[] => r.k === 'result' ? [] : [[i, intern(r.k), r.k === 'you' ? '' : r.text, time(r.at), r.k === 'call' ? r.name : false,
    r.k === 'call' ? done.get(r.id)?.error ?? intern('running') : false]]);
});
L.CMD('prompt-window', '', '', 'Show beside the prompt being written what the agent that asked for it answered last, or every prompt before it and what came of each. Without such an agent the prompt stands alone.', () => {
  Ed.installAgentSurface();
  L.evalText("(require 'prompt-window)");
  return L.call('prompt-window-open');
});
Ed.blockingEditorPrimitive('prompt-session-call', 'SESSION KEY ROW', 'The call ROW of the prompt KEY of SESSION, read again from the file: (INPUT . OUTPUT), both text.', async ([x, key, row]) => {
  const s = sessionOf(x), t = turnOf(s, key), call = t.rows[row as number];
  if (call?.k !== 'call') return signal('user-error', 'No call here');
  type Part = Record<string, unknown>;
  const record = async (r: { o: number; n: number }): Promise<Part> => {
    const part = await read(s, r.n + 1, Math.max(0, r.o - 1));
    if (!part || part.identity !== s.identity) return replaced(s);
    return JSON.parse(globalThis.EdFileCodec.decode(part.bytes).text).message ?? {};
  };
  const parts = (m: Part) => (Array.isArray(m.content) ? m.content as Part[] : []);
  const said = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => typeof p?.text === 'string' ? p.text : '[a picture]').join('\n') : c === undefined ? '' : JSON.stringify(c);
  const p = parts(await record(call)).find(p => p.id === call.id), input = (p?.input ?? p?.arguments ?? {}) as Part;
  const only = typeof input.command === 'string' ? input.command : Object.entries(input).map(([k, v]) => typeof v === 'string' && v.includes('\n') ? `${k}:\n${v}` : `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');
  const r = t.rows.find(r => r.k === 'result' && r.id === call.id) as Extract<Row, { k: 'result' }> | undefined;
  const m = r && await record(r);
  return new L.Pair(only, m ? said(m.role === 'toolResult' ? m.content : parts(m).find(p => p.tool_use_id === call.id)?.content) : '');
});
})();
