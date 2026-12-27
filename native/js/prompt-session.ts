/* The conversation around a prompt: Claude Code, omp and Codex start this program as the editor of the prompt being written,
   so the session is found from the processes above this one, and read from its own file, the end first. Every frame is a
   process of its own, so two prompts written at once keep their conversations apart. For scm/prompt-window.scm. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, H = globalThis.EdHost, { signal, intern } = L;
/* What the reader keeps of a record; AT is a time in milliseconds, O the byte its line begins at and N how long that is. */
type Row = { o: number; at: number; k: 'you'; text: string; up?: number; aside?: boolean }
  | { o: number; at: number; k: 'other' | 'said' | 'stopped' | 'compacted'; text: string }
  | { o: number; at: number; k: 'call'; id: string; name: string; text: string; does: string; paths: string[]; n: number; item?: boolean; wraps?: boolean }
  | { o: number; at: number; k: 'result'; id: string; error: string | false; n: number; item?: boolean }
  // Codex: the last MANY prompts, asides not counted, were taken back.
  | { o: number; at: number; k: 'back'; many: number };
type Call = Extract<Row, { k: 'call' }>;
type Wire = Record<string, any>; // any: JSON of another program, looked at field by field
interface Parsed { rows: Row[]; wants: [number, string][]; found: [string, number][] }
/* A session. ROWS are those from byte FROM up to END, which is -1 until something is read, and WANTS the prompts whose
   parent stands before FROM. Its own file is the first of FILES; a session of Codex may go on from a part of another file,
   NEXT, whose bytes are counted down from 0: byte N of a file is AT + N of the session. */
interface SessionFile { path: string; at: number; identity: string }
interface Session { harness: Harness; id: string; cwd: string; files: SessionFile[]; next: Base | null; whole: boolean; paginated: boolean; begin: (() => Promise<void>) | null; rows: Row[]; from: number; end: number; wants: Map<string, number[]>; busy: Promise<unknown> | null; turns: Turn[] | null; __print(): string }
interface Turn { key: number; at: number; text: string | false; rows: Row[]; aside: boolean; hidden: Set<string> }
interface Base { thread_id: string; end_byte_offset: number }
/* The sessions that could have asked, the newest first; SURE if there is one and it is the one. */
interface Choices { found: { s: Session; at: number; title: string }[]; sure: boolean }
/* A program that asks for prompts: AGENT is Workbench's word for it. FIND gives its session if the process P is that
   program, null if it is not, false if it is but its session cannot be told, and a function where it is one of several. */
interface Harness { name: string; agent: string; find(p: Process, home: string): Session | null | false | (() => Promise<Choices>); step(record: Wire, id: string): { input?: string | Wire; output?: string } }

/* ---------- a part of the file, on a worker ---------- */
/* What a record of Codex tells of a call: what it was given (INPUT), what it gave (OUTPUT), or both. SAYS is what it is
   about, FAILED what to say of a failure without output. An ITEM tells what was done, whoever asked for it: a call of its
   own, or more about one that has the same ID. A script of Codex's code mode WRAPS calls that have items too. */
interface CodexStep { id: string; name?: string; says?: string[]; paths?: string[]; input?: string | Wire; output?: string; failed?: string | false; item?: boolean; wraps?: boolean }
function codexStep(payload: Wire, paginated: boolean): CodexStep | null {
  const item = payload.type === 'item_completed' || payload.type === 'patch_apply_end', p: Wire = payload.type === 'item_completed' ? payload.item ?? {} : payload;
  const id = String(p.call_id ?? p.id);
  const plain = (c: unknown): string => {
    const s = Array.isArray(c) ? (/^(?:\S*\/)?(?:ba|z|da)?sh$/.test(c[0]) && /^-l?c$/.test(c[1]) && c.length === 3 ? c[2] : c.join(' ')) : String(c ?? '');
    const m = /^(?:\S*\/)?(?:ba|z|da)?sh -l?c '((?:[^']|'\\'')*)'\s*$/.exec(s) ?? /^(?:\S*\/)?(?:ba|z|da)?sh -l?c "([^"\\$`]*)"\s*$/.exec(s);
    return m ? m[1].replaceAll("'\\''", "'") : s;
  };
  const patch = (s: string): CodexStep => ({ id, name: 'apply_patch', paths: [...s.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(m => m[1].trim()), input: s });
  const command = (c: unknown): CodexStep => {
    const s = plain(c);
    return /^\*\*\* Begin Patch/m.test(s) && /\bapply_?patch\b/.test(s) ? patch(s) : { id, name: 'shell', says: [s], input: s };
  };
  const text = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => typeof x?.text === 'string' ? x.text : '[a picture]').join('\n') : '';
  const status = (output: string, failed: boolean): CodexStep => ({ id, output, failed: failed && (p.status === 'declined' ? 'Declined' : 'Failed') });
  switch (p.type) {
    case 'local_shell_call': return command(p.action?.command);
    case 'function_call': {
      const input: Wire = JSON.parse(p.arguments || '{}'), name = String(p.name);
      if (/^(?:shell|shell_command|exec_command|container\.exec)$/.test(name)) return command(input.cmd ?? input.command);
      // It is what the agent says; so it stands there also as its message.
      if (name === 'request_user_input_async' || name === 'send_message_to_user_async') return null;
      const about = input.task_name ?? input.target;
      return { id, name: String(p.namespace).startsWith('mcp__') ? `${p.namespace}__${name}` : name, says: typeof about === 'string' ? [about] : undefined, input };
    }
    case 'custom_tool_call': {
      const script = String(p.input);
      if (p.name === 'apply_patch') return patch(script);
      if (p.name !== 'exec') return { id, name: String(p.name), says: [script], input: script };
      const tools = [...script.matchAll(/\btools\.(\w+)\s*\(/g)].map(m => m[1]);
      const commands = [...script.matchAll(/\btools\.exec_command\s*\(\s*\{[^]*?\bcmd["']?\s*:\s*(?:"((?:[^"\\]|\\[^])*)"|'((?:[^'\\]|\\[^])*)'|`((?:[^`\\]|\\[^])*)`)/g)]
        .map(m => plain((m[1] ?? m[2] ?? m[3]).replace(/\\([^])/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c))));
      const own = paginated ? /^(?:exec_command|apply_patch|view_image|web__\w+|mcp__\w+)$/ : /^apply_patch$/;
      return { id, name: commands.length ? 'shell' : tools.some(t => /(?:^|__)spawn_agent$/.test(t)) ? 'spawn_agent' : 'exec', says: commands.length ? commands.map(c => c.trim().split('\n')[0]) : [script.replace(/^\s*\/\/ *@exec:.*\n/, '')],
        input: commands.length === 1 && tools.length === 1 ? commands[0] : script, wraps: tools.length > 0 && (paginated ? tools.some(t => own.test(t)) : tools.every(t => own.test(t))) };
    }
    case 'web_search_call': return { id, name: 'web_search', says: [p.action?.query ?? p.action?.queries?.[0] ?? p.action?.url ?? ''], input: p.action ?? {}, output: '', failed: false };
    case 'function_call_output': case 'custom_tool_call_output': {
      // Before the output stand lines about it: how it ended, how long it took.
      const all = text(p.output), head = /^(?:[^\n]*\n){0,8}?(?:Output:(?:\n|$)|(?=aborted by user))/.exec(all)?.[0] ?? '', known = /^(?:Exit code|Wall time|Chunk ID|Script \w+)/.test(head) ? head : '';
      const code = /^(?:Exit code:|Process exited with code) (-?\d+)$/m.exec(known)?.[1], output = all.slice(known.length);
      const failed = code !== undefined && code !== '0' || /^Script (?:failed|terminated)/.test(known) || /^(?:aborted by user|apply_patch verification failed|exec_command failed|failed to parse function arguments)/.test(output);
      return { id, output, failed: failed && (code ? `Exit code ${code}` : 'Failed') };
    }
    case 'CommandExecution': {
      if (p.source === 'user_shell' || p.source === 'unified_exec_interaction') return null;
      const output = String(p.aggregated_output || [p.stdout, p.stderr].filter(Boolean).join('\n')), kinds = { read: 'read', search: 'grep', list_files: 'ls' } as Wire;
      const looks: Wire[] = p.parsed_cmd ?? [], looking = looks.length > 0 && looks.every(l => kinds[l.type]), kind = looks[0]?.type;
      // A search that finds nothing ends with 1.
      const failed = p.status === 'failed' && !(looking && kind === 'search' && p.exit_code === 1 && !output) || p.status === 'declined';
      return { ...command(p.command), ...looking ? { name: kinds[kind], says: [...new Set(looks.map(l => String((l.type === 'search' ? l.query : '') || l.path || l.name || l.cmd)))] } : {},
        item, output, failed: failed && (p.exit_code ? `Exit code ${p.exit_code}` : status('', true).failed) };
    }
    case 'FileChange': case 'patch_apply_end': {
      const changes = Object.entries<Wire>(p.changes ?? {}), failed = p.success === false || /^(?:failed|declined)$/.test(p.status);
      return { ...status((failed ? p.stderr || p.stdout : p.stdout || p.stderr) ?? '', failed), item, name: 'apply_patch', paths: changes.map(([f]) => f), input: changes.map(([f, c]) => `${c.type} ${f}\n${c.unified_diff ?? c.content ?? ''}`).join('\n') };
    }
    case 'McpToolCall': return { ...status(p.error?.message ?? text(p.result?.content), p.status === 'failed' || p.result?.isError === true), item, name: `mcp__${p.server}__${p.tool}`, input: p.arguments ?? {} };
    case 'Extension': case 'WebSearch': return p.type === 'Extension' && p.kind !== 'web.search' ? null : { ...status('', false), item, name: 'web_search', says: [p.query ?? ''], input: p.action ?? {} };
    case 'ImageView': return { ...status('', false), item, name: 'view_image', says: [String(p.path).replace(/^file:\/\//, '')], input: { path: p.path } };
  }
  return null;
}
/* Whole lines of a session as rows; CODEX for one of Codex, else it is of Claude Code or omp. WANTED are ids to look for:
   a prompt that does not follow what stands before it was written after going back, and what it left behind is no part of
   the conversation. */
function parse({ bytes, start, wanted, cwd, codex }: { bytes: Uint8Array; start: number; wanted: string[]; cwd: string; codex: 'legacy' | 'paginated' | false }): Parsed {
  if (!globalThis.EdFileCodec) installFileCodec();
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
  const DOES: [RegExp, string][] = [[/^(?:bash|eval|monitor|powershell|shell)$/, 'run'], [/^(?:write|edit|multiedit|notebookedit|apply_patch)$/, 'edit'], [/^(?:agent|task|workflow|spawn_agent)$/, 'helper']];
  const about = (low: string, input: Wire) => SAYS.filter(([re]) => re.test(low)).flatMap(([, f]) => f).map(f => one(typeof input[f] === 'string' ? input[f] : '')).find(Boolean) ?? one(input.questions?.[0]?.question);
  const does = (low: string) => DOES.find(([re]) => re.test(low))?.[1] ?? 'other';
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
        const path = input.file_path ?? input.path ?? input.notebook_path;
        rows.push({ o, at, k: 'call', id: String(p.id), name, text: near(about(low, input)), does: does(low), paths: typeof path === 'string' ? [path] : [], n });
      }
      if (!some && m.stopReason === 'error') rows.push({ o, at, k: 'said', text: one(m.errorMessage) || 'The model answered with an error' });
      if (m.stopReason === 'aborted') rows.push({ o, at, k: 'stopped', text: '' });
    }
    if (typeof id === 'string') { ids.set(id, o); recent.add(id); if (looked.has(id)) found.push([id, o]); }
  };
  // Codex saves what a person sees as events or items, and what the model got as responses. The words of both are in both,
  // those Codex says in the person's name only in the latter; so words are read from the first, and calls from both.
  const readCodex = (o: number, n: number, line: string) => {
    if (!line) return;
    const r: Wire = JSON.parse(line), at = Date.parse(r.timestamp) || 0, p: Wire = r.payload ?? {}, response = r.type === 'response_item';
    if (r.type === 'compacted') { rows.push({ o, at, k: 'compacted', text: '' }); return; }
    if (!response && r.type !== 'event_msg') return;
    const it: Wire = p.type === 'item_completed' ? p.item ?? {} : p, content: Wire[] = Array.isArray(it.content) ? it.content : [];
    const words = content.map(c => (typeof c?.text === 'string' ? c.text : '')).join('');
    const you = (text: string, images = 0, aside = false) => {
      text = text.slice(text.lastIndexOf('\n## My request for Codex:\n') + 1).replace(/^## My request for Codex:\n/, '').trim();
      if (text || images) rows.push({ o, at, k: 'you', text: (text || (images === 1 ? '[a picture]' : `[${images} pictures]`)).slice(0, 65536), aside });
    };
    const said = (text: unknown) => { if (typeof text === 'string' && text.trim()) rows.push({ o, at, k: 'said', text: text.trim() }); };
    const other = (from: unknown, text: string) => rows.push({ o, at, k: 'other', text: `${String(from ?? 'A helper').split('/').pop()}: ${one(text) || 'a message'}` });
    if (it.type === 'user_message') you(String(it.message ?? ''), (it.images?.length ?? 0) + (it.local_images?.length ?? 0));
    else if (it.type === 'UserMessage') you(words, content.filter(c => /image$/i.test(c?.type)).length);
    else if (it.type === 'AgentMessage') said(words);
    else if (it.type === 'agent_message') { if (response) other(it.author, words.replace(/^Message Type: [^]*?\nPayload:\n/, '')); else said(it.message); }
    else if (it.type === 'Plan') said(it.text);
    else if (it.type === 'task_complete') { if (it.error && !it.last_agent_message) said(one(it.error.message) || 'The model answered with an error'); }
    else if (it.type === 'turn_aborted') { if (it.reason === 'interrupted') rows.push({ o, at, k: 'stopped', text: '' }); }
    else if (it.type === 'thread_rolled_back') rows.push({ o, at, k: 'back', many: Number(it.num_turns) || 0 });
    else if (it.type === 'entered_review_mode' || it.type === 'EnteredReviewMode') you(`/review ${it.user_facing_hint ?? ''}`, 0, true);
    else if (it.type === 'message') {
      if (it.role !== 'user') return;
      const command = /^<user_shell_command>\s*<command>\n?([^]*?)\n?<\/command>/.exec(words), note = /^<subagent_notification>([^]*)<\/subagent_notification>/.exec(words);
      if (command) you(`! ${command[1]}`, 0, true);
      else if (note) { const { agent_path, status } = JSON.parse(note[1]); other(agent_path, String(typeof status === 'string' ? status : Object.values(status ?? {})[0] ?? '')); }
    } else {
      const s = codexStep(p, codex === 'paginated');
      if (s?.name !== undefined) {
        const low = s.name.toLowerCase(), names = s.paths ?? s.says;
        rows.push({ o, at, k: 'call', id: s.id, name: s.name, text: names ? names.map(x => near(one(x))).join(', ') : near(about(low, s.input as Wire)), does: does(low), paths: (s.paths ?? []).map(f => (f.startsWith('/') ? f : `${cwd}/${f}`)), n, item: s.item, wraps: s.wraps });
      }
      if (s?.output !== undefined) rows.push({ o, at, k: 'result', id: s.id, error: s.failed ? one(/(?:^|\n)Script error:\n([^]*)/.exec(s.output)?.[1] ?? s.output) || s.failed : false, n, item: s.item });
    }
  };
  const lines = globalThis.EdFileCodec.decode(bytes).text.split('\n');
  let at = 0;
  for (const line of lines) {
    const end = bytes.indexOf(10, at), next = end < 0 ? bytes.length : end + 1;
    // A record that is not what it should be is passed over alone.
    try { (codex ? readCodex : read)(start + at, next - at, line); } catch { /* the next one */ }
    at = next;
  }
  return { rows, wants, found };
}
const installFileCodec = globalThis.EdFileCodec.install;
let ready = false;
function parsing(s: Session, bytes: Uint8Array, start: number): Promise<Parsed> {
  if (!ready) { globalThis.EdPool.define('prompt-session', parse as EdPoolJobFn, [installFileCodec, codexStep]); ready = true; }
  const own = bytes.slice();
  return globalThis.EdPool.run<Parsed>('prompt-session', { bytes: own, start, wanted: [...s.wants.keys()], cwd: s.cwd, codex: s.harness === CODEX && (s.paginated ? 'paginated' : 'legacy') },
    { priority: 'ui', transfer: [own.buffer], timeout: globalThis.EdPool.JOB_LIMIT, fallback: 'local' });
}

/* ---------- reading the file ---------- */
const PART = 1 << 20, MOST = 32 << 20;
function took(s: Session, part: EdFileLines, p: Parsed, earlier: boolean) {
  for (const [id, o] of p.found) { for (const at of s.wants.get(id) ?? []) { const r = s.rows.find(r => r.o === at && r.k === 'you'); if (r?.k === 'you') r.up = o; } s.wants.delete(id); }
  for (const [o, id] of p.wants) s.wants.set(id, [...s.wants.get(id) ?? [], o]);
  s.rows = earlier ? [...p.rows, ...s.rows] : [...s.rows, ...p.rows];
  if (!earlier) s.end = part.end;
  s.turns = null;
}
const read = (f: SessionFile, limit: number, from: number) => H.files!.readRegularLines!(f.path, limit, from);
/* The part before the one held, or at first the end, at least SIZE bytes; false when there is none. */
async function readEarlier(s: Session, size: number): Promise<boolean> {
  const first = s.end < 0;
  if (first) await s.begin?.();
  if (s.whole) return false;
  const file = s.files[s.files.length - 1], reached = async (from: number) => {
    s.from = file.at + from;
    if (from === 0) { const base = s.next && await codexBase(s, s.next, file.at); if (base) s.files.push(base); else s.whole = true; }
    return true;
  };
  for (let n = size; ; n = Math.min(MOST, n * 4)) {
    let to = s.from - file.at;
    if (first) { const end = await read(file, 1, 0); if (!end) return false; to = end.size; file.identity = end.identity; }
    const from = Math.max(0, to - n), part = await read(file, to - from, from);
    if (!part || part.identity !== file.identity) return replaced(s);
    if (part.end <= part.start && from > 0) {
      // One record fills it all: past the most that is read at once it is passed over.
      if (n < MOST) continue;
      if (first) s.end = to;
      return reached(from);
    }
    if (first) s.end = part.end;
    took(s, part, await parsing(s, part.bytes, file.at + part.start), true);
    return reached(part.start);
  }
}
function replaced(s: Session): never {
  s.rows = []; s.from = s.end = -1; s.whole = false; s.files.length = 1; s.wants.clear(); s.turns = null;
  return signal('user-error', 'The session was replaced by another; ask again') as never;
}
/* What was written since the end was read. */
async function readLater(s: Session): Promise<boolean> {
  if (s.end < 0) return readEarlier(s, PART);
  const after = Math.max(0, s.end - 1), part = await read(s.files[0], MOST, after);
  if (!part || part.identity !== s.files[0].identity || part.size < s.end) return replaced(s);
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
  const out: Turn[] = [], calls = new Map<string, Call>(), told = new Set<string>();
  let g = 0;
  gone.sort((a, b) => a[0] - b[0]);
  for (const r of s.rows) {
    while (g < gone.length && r.o >= gone[g][1]) g++;
    if (gone.slice(g).some(([a, b]) => r.o >= a && r.o < b)) continue;
    if (r.k === 'back') { for (let n = r.many; n > 0 && out.length;) if (!out.pop()!.aside) n--; continue; }
    if (r.k === 'you') { out.push({ key: r.o, at: r.at, text: r.text, rows: [], aside: r.aside === true, hidden: new Set() }); continue; }
    // What an item tells of a call goes before what the call and its result do.
    if (r.k === 'call') {
      const c = r.item && calls.get(r.id);
      if (c) { Object.assign(c, { name: r.name, text: r.text, does: r.does, paths: r.paths }); continue; }
      calls.set(r.id, r);
    } else if (r.k === 'result') { if (r.item) told.add(r.id); else if (told.has(r.id)) continue; }
    if (!out.length) out.push({ key: r.o, at: r.at, text: false, rows: [], aside: false, hidden: new Set() });
    out[out.length - 1].rows.push(r);
  }
  for (const t of out) for (const [i, r] of t.rows.entries()) {
    if (r.k !== 'call' || !r.wraps) continue;
    // A script that has ended is shown as what it did, and by itself only where it failed for a reason of its own.
    const rest = t.rows.slice(i), end = rest.findIndex(x => x.k === 'result' && x.id === r.id), result = rest[end];
    if (result?.k === 'result' && (result.error === false || rest.slice(0, end).some(x => x.k === 'result' && x.error !== false))) t.hidden.add(r.id);
  }
  return s.turns = out;
}
const shown = (t: Turn, r: Row) => !(r.k === 'call' || r.k === 'result') || !t.hidden.has(r.id);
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
const failed = (t: Turn) => t.rows.filter(r => r.k === 'result' && r.error !== false && shown(t, r)).length;
const count = (t: Turn, does: string) => t.rows.filter((r): r is Call => r.k === 'call' && r.does === does && shown(t, r));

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
const open = (p: Process) => names(`/proc/${p.pid}/fd`).map(fd => attempt(() => H.files!.truename(`/proc/${p.pid}/fd/${fd}`)) ?? '');
function claudeSession(p: Process, home: string): Session | null {
  const dir = globalThis.EdNativeHost.env('CLAUDE_CONFIG_DIR') || home + '/.claude';
  const it = attempt(() => JSON.parse(H.files!.readRegular(`${dir}/sessions/${p.pid}.json`, 1 << 20) ?? 'null'));
  // A file left by a process that had this number before is not about this one.
  if (typeof it?.sessionId !== 'string' || !/^[\w-]+$/.test(it.sessionId) || it.procStart !== p.started) return null;
  const cwd = typeof it.cwd === 'string' ? it.cwd : '', at = (slug: string) => `${dir}/projects/${slug}/${it.sessionId}.jsonl`;
  const own = at(cwd.replace(/[^a-zA-Z0-9]/g, '-')), path = H.files!.exists(own) ? own : names(dir + '/projects').map(at).find(f => H.files!.exists(f));
  return session(CLAUDE, it.sessionId, cwd, path ?? '');
}
const OMP = /\/sessions\/[^/]+\/[^/]+_[\w-]+\.jsonl$/;
const ompId = (path: string) => path.slice(path.lastIndexOf('_') + 1, -'.jsonl'.length);
function ompSession(p: Process, home: string): Session | null {
  if (p.name !== 'omp') return null;
  // omp keeps its session open while it writes to it; what it opened for a helper lies a directory deeper.
  const held = open(p).find(f => OMP.test(f));
  if (held) return session(OH_MY_PI, ompId(held), '', held);
  // Before it has written anything it is known from the note it keeps for its terminal, /dev/pts/N.
  const pts = p.tty & 0xff | p.tty >>> 12 & 0xfff00, note = attempt(() => H.files!.readRegular(`${home}/.omp/agent/terminal-sessions/pts-${pts}`, 65536));
  const [cwd, path] = note?.split('\n') ?? [];
  const here = attempt(() => H.files!.truename(`/proc/${p.pid}/cwd`));
  const own = path && cwd === here && OMP.test(path) && H.files!.exists(path) ? path : '';
  return session(OH_MY_PI, ompId(own), '', own);
}
/* Codex holds the file of each session it runs open, .../sessions/YYYY/MM/DD/rollout-TIME-ID.jsonl, with _ID after it once
   the owner went back, and a lock by the name of each from the moment it begins. Where Codex runs its sessions in a server
   apart from its windows, a window holds none, and the server those of all windows. */
const ROLLOUT = /\/sessions\/\d+\/\d+\/\d+\/rollout-[\dT-]+?-([\da-f]{8}-[\da-f-]{27})(?:_[\da-f-]+)?\.jsonl$/, LOCK = /\/thread-writer-locks\/([\da-f-]{36})\.lock$/;
function codexOpen(p: Process): Map<string, string> {
  const out = new Map<string, string>(), all = open(p);
  for (const f of all) { const m = LOCK.exec(f); if (m) out.set(m[1], ''); }
  for (const f of all) { const m = ROLLOUT.exec(f); if (m) out.set(m[1], f); }
  return out;
}
/* The first record of a file of Codex, which says what it is. */
async function codexMeta(path: string): Promise<{ meta: Wire; identity: string } | null> {
  for (let n = 1 << 16; n <= MOST; n *= 8) {
    const part = await H.files!.readRegularLines!(path, n, 0);
    if (!part) return null;
    if (part.end > 0) return { meta: JSON.parse(globalThis.EdFileCodec.decode(part.bytes).text.split('\n')[0]).payload ?? {}, identity: part.identity };
  }
  return null;
}
/* The file a session goes on from. */
async function codexBase(s: Session, base: Base, at: number): Promise<SessionFile | null> {
  const dir = /^(.*\/sessions)\//.exec(s.files[0].path)![1], below = (d: string) => names(d).map(n => `${d}/${n}`);
  const path = below(dir).flatMap(below).flatMap(below).flatMap(below).find(f => f.endsWith(`-${base.thread_id}.jsonl`) || f.endsWith(`_${base.thread_id}.jsonl`)), it = path && await codexMeta(path);
  // One that goes on from itself has no beginning.
  if (!it || s.files.some(f => f.path === path) || !(base.end_byte_offset > 0)) return null;
  s.next = it.meta.history_base ?? null;
  return { path, at: at - base.end_byte_offset, identity: it.identity };
}
const isCodex = (p: Process) => p.name === 'codex' || p.name === '.codex-wrapped';
const isHelper = (meta: Wire) => !!(meta.source?.subagent || meta.source?.internal);
const codexIs = (id: string, path: string, meta: Wire) => ({ id, cwd: meta.cwd ?? '', files: path ? [{ path, at: 0, identity: '' }] : [], next: meta.history_base ?? null, paginated: meta.history_mode === 'paginated', whole: !path });
/* The server in the background, from the note it keeps of itself; one left by a process that had this number before is not about this one. */
function codexServer(home: string): Process | null {
  const dir = `${globalThis.EdNativeHost.env('CODEX_HOME') || home + '/.codex'}/app-server-daemon`;
  for (const name of ['daemon.pid', 'app-server.pid']) {
    const it = attempt(() => JSON.parse(H.files!.readRegular(`${dir}/${name}`, 65536) ?? 'null')), p = Number.isInteger(it?.pid) ? attempt(() => processOf(it.pid)) : null;
    if (p && isCodex(p) && String(it.processIdentity?.startTicks) === p.started) return p;
  }
  return null;
}
/* What the owner asked for first, from the head of the file. */
async function codexTitle(s: Session): Promise<string> {
  for (let n = 1 << 16; ; n *= 4) {
    const part = await read(s.files[0], n, 0), first = part && (await parsing(s, part.bytes, 0)).rows.find(r => r.k === 'you' && !r.aside);
    if (first?.k === 'you') return first.text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, 400);
    if (!part || n >= PART || part.end >= part.size) return '';
  }
}
/* The sessions the server holds open in the folder of its window P. Which of them P shows it does not say: there is no doubt
   only where one has this folder, the folder of every other is known, and P was not told to work in another place. */
function codexServed(p: Process, home: string): false | (() => Promise<Choices>) {
  const server = codexServer(home), here = attempt(() => H.files!.truename(`/proc/${p.pid}/cwd`)), live = server && here ? codexOpen(server) : null;
  if (!live?.size) return false;
  return async () => {
    const args = attempt(() => H.files!.readRegular(`/proc/${p.pid}/cmdline`, PART)), found: Choices['found'] = [];
    let sure = !!args && !args.split('\0').some(a => /^(?:-C|--(?:cd|remote|worktree)(?:=|$))/.test(a));
    for (const [id, path] of live) {
      const meta = path ? (await codexMeta(path).catch(() => null))?.meta : null;
      // One just begun has no file yet, so its folder is not known.
      if (typeof meta?.cwd !== 'string') { sure = false; continue; }
      if (isHelper(meta) || (attempt(() => H.files!.truename(meta.cwd)) ?? meta.cwd) !== here) continue;
      const s = Object.assign(session(CODEX, '', '', ''), codexIs(id, path, meta));
      found.push({ s, at: Date.parse(meta.timestamp) || 0, title: await codexTitle(s).catch(() => '') });
    }
    return { found: found.sort((a, b) => b.at - a.at), sure: sure && found.length === 1 };
  };
}
function codexSession(p: Process, home: string): ReturnType<Harness['find']> {
  if (!isCodex(p)) return null;
  const held = codexOpen(p);
  if (!held.size) return codexServed(p, home);
  const s = session(CODEX, held.size === 1 ? [...held.keys()][0] : '', '', '');
  s.whole = false;
  s.begin = async () => {
    // Its helpers' sessions are open too; one it was in before stays so for a minute.
    const own: { id: string; path: string; meta: Wire }[] = [];
    for (const [id, path] of codexOpen(p)) {
      const meta = path ? (await codexMeta(path))?.meta ?? {} : {};
      if (!isHelper(meta)) own.push({ id, path, meta });
    }
    if (own.length !== 1) signal('user-error', 'Codex has more than one session open, and which of them asked cannot be told');
    Object.assign(s, codexIs(own[0].id, own[0].path, own[0].meta));
  };
  return s;
}
/* In Claude Code's and omp's files a call and its result stand in messages, under its ID. */
function messageStep(record: Wire, id: string) {
  const m: Wire = record.message ?? {}, parts: Wire[] = Array.isArray(m.content) ? m.content : [];
  const said = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => typeof p?.text === 'string' ? p.text : '[a picture]').join('\n') : c === undefined ? '' : JSON.stringify(c);
  const p = parts.find(p => p.id === id);
  return { input: (p?.input ?? p?.arguments ?? {}) as Wire, output: said(m.role === 'toolResult' ? m.content : parts.find(p => p.tool_use_id === id)?.content) };
}
const CLAUDE: Harness = { name: 'Claude Code', agent: 'claude', find: claudeSession, step: messageStep };
const OH_MY_PI: Harness = { name: 'omp', agent: 'omp', find: ompSession, step: messageStep };
const CODEX: Harness = { name: 'Codex', agent: 'codex', find: codexSession, step: record => codexStep(record.payload ?? {}, true) ?? {} };
const sessions = new WeakSet<object>();
function session(harness: Harness, id: string, cwd: string, path: string): Session {
  const s: Session = { harness, id, cwd, files: path ? [{ path, at: 0, identity: '' }] : [], next: null, whole: !path, paginated: false, begin: null, rows: [], from: -1, end: -1, wants: new Map(), busy: null, turns: null, __print: () => '#<prompt-session>' };
  sessions.add(s); return s;
}
const alone = () => Ed.message('Codex keeps this session in its background server; start it with --no-daemon to see its answers here');
let choices: (() => Promise<Choices>) | null = null;
function find(): Session | boolean {
  choices = null;
  if (!H.files?.readRegularLines) return false;
  const home = H.dirs!.home;
  for (let p = attempt(() => processOf('self')), i = 0; p && i < 16; i++) {
    p = p.parent > 1 ? attempt(() => processOf(p!.parent)) : null;
    for (const h of [CLAUDE, OH_MY_PI, CODEX]) {
      const s = p && h.find(p, home);
      if (typeof s === 'function') { choices = s; return true; }
      if (s === false) alone();
      if (s !== null) return s;
    }
  }
  return false;
}

/* ---------- for Scheme ---------- */
const sessionOf = (x: SchemeValue): Session => sessions.has(x as object) ? x as unknown as Session : signal('wrong-type-argument', 'Expected a prompt session', x) as never;
const turnOf = (s: Session, key: SchemeValue): Turn => turnsOf(s).find(t => t.key === key) ?? signal('user-error', 'No such prompt in this session') as never;
const time = (n: number): SchemeValue => n || false;
L.D('prompt-session', '', 'The session of Claude Code, omp or Codex this program was started from to edit a prompt; #f without one, #t where prompt-session-choices-later has to say.', () => find() as unknown as SchemeValue);
L.D('prompt-session-choices-later', 'FN', 'Look without waiting for the sessions that could have asked for the prompt, when prompt-session gave #t. FN gets a vector of #(SESSION AT TITLE), the newest first, AT or TITLE #f when not known, and whether the one there is asked for certain.', ([fn]: SchemeValue[]) => {
  const give = L.toFn(fn), look = choices;
  void (async () => {
    const { found, sure } = await look!();
    if (!found.length) alone();
    Ed.deferCommand(() => { Ed.runTimer(() => { L.apply(give, [found.map(c => [c.s as unknown as SchemeValue, time(c.at), c.title || false]), sure]); }); });
  })();
  return false;
});
L.D('prompt-session-harness', 'SESSION', 'Whose session it is: Claude Code, omp or Codex.', ([x]: SchemeValue[]) => sessionOf(x).harness.name);
L.D('prompt-session-agent', 'SESSION', 'SESSION as an agent of Workbench, for agent-tree-open, or #f where no Workbench is set up or SESSION has not begun.', ([x]: SchemeValue[]) => {
  const s = sessionOf(x), host = H.files!.readRegular('/proc/sys/kernel/hostname', 256)?.trim();
  // The name Workbench gives a session it learns of from its files (observed/mod.rs there, id_of).
  return s.id && Ed.workbenchAgent ? Ed.workbenchAgent('o_' + globalThis.__n.aiSha256(`${host}/${s.harness.agent}/${s.id}`).slice(0, 16), s.harness.name) : false;
});
L.D('prompt-session-whole?', 'SESSION', 'Whether SESSION is read from its beginning.', ([x]: SchemeValue[]) => sessionOf(x).whole);
L.D('prompt-session-read-later', 'SESSION WHAT FN', 'Read more of SESSION without waiting: with WHAT the symbol earlier the part before what is held, at first the end; with later what was written since. FN then gets #t, #f when there is nothing more, or a string saying what went wrong.', ([x, what, fn]: SchemeValue[]) => {
  const s = sessionOf(x), give = L.toFn(fn), later = what === intern('later');
  void (async () => {
    while (s.busy) await s.busy;
    let answer: SchemeValue;
    const work = later ? readLater(s) : readEarlier(s, s.end < 0 ? PART : 8 * PART);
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
      failed(t), new Set(count(t, 'edit').flatMap(r => r.paths)).size, count(t, 'run').length, count(t, 'helper').length] as SchemeValue;
  }));
L.D('prompt-session-matches', 'SESSION QUERY', 'The prompts of SESSION in which, or in what followed them, every word of QUERY stands, whatever its case: a list of (KEY . LINE), LINE the first line but the prompt’s own that has the first word, or #f.', ([x, query]: SchemeValue[]) => {
  const words = L.S.str(query, 'prompt-session-matches').toLowerCase().split(/\s+/).filter(Boolean), out: SchemeValue[] = [];
  for (const t of turnsOf(sessionOf(x))) {
    const said = t.rows.filter(r => shown(t, r)).map(r => r.k === 'result' ? r.error || '' : r.k === 'call' ? `${r.name} ${r.text}` : r.k === 'back' ? '' : r.text), all = [t.text || '', ...said].join('\n').toLowerCase();
    if (!words.every(w => all.includes(w))) continue;
    const line = (t.text || '').toLowerCase().includes(words[0] ?? '') ? undefined : said.flatMap(s => s.split('\n')).find(l => l.toLowerCase().includes(words[0]));
    out.push(new L.Pair(t.key, line?.trim() || false));
  }
  return L.listOf(out);
});
L.D('prompt-session-steps', 'SESSION KEY', 'What came after the prompt KEY of SESSION: a vector of #(ROW KIND TEXT AT NAME ERROR), KIND said, call, other, stopped or compacted; NAME is the tool of a call and ERROR its failure in a line, or #f, or running.', ([x, key]: SchemeValue[]) => {
  const s = sessionOf(x), t = turnOf(s, key), done = new Map<string, Extract<Row, { k: 'result' }>>();
  for (const r of t.rows) if (r.k === 'result') done.set(r.id, r);
  return t.rows.flatMap((r, i): SchemeValue[] => r.k === 'result' || r.k === 'back' || !shown(t, r) ? [] : [[i, intern(r.k), r.text, time(r.at), r.k === 'call' ? r.name : false,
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
  const record = async (r: { o: number; n: number }) => {
    const f = s.files.find(f => r.o >= f.at)!, part = await read(f, r.n + 1, Math.max(0, r.o - f.at - 1));
    if (!part || part.identity !== f.identity) return replaced(s);
    return s.harness.step(JSON.parse(globalThis.EdFileCodec.decode(part.bytes).text), call.id);
  };
  const input = (await record(call)).input ?? {}, given = typeof input === 'string' ? input : input.command;
  const only = typeof given === 'string' ? given : Object.entries(input).map(([k, v]) => typeof v === 'string' && v.includes('\n') ? `${k}:\n${v}` : `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n');
  const r = t.rows.findLast((r): r is Extract<Row, { k: 'result' }> => r.k === 'result' && r.id === call.id);
  return new L.Pair(only, r ? (await record(r)).output ?? '' : '');
});
})();
