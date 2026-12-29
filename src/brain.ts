/* Documents of second-brain. Everything is asked with `ask`: on the desktop through the second-brain program,
   in an attached frame through edwind. A document opens as a Markdown draft with its fields in front matter and is
   saved by `put`, which sends only the fields that changed, on top of what was read. Files and addresses open as
   read-only records. The agenda is computed here from the open documents tagged issue. */
interface BrainPickerRow { id: string; kind: string; title: string; annotation: string }
interface BrainStartTask { id: string; title: string }
declare var EdBrainPicker: {
  search(query?: string): Promise<readonly BrainPickerRow[]>;
  preview(id: string): Promise<string>;
  open(id: string): Promise<EdBuffer | false>;
  prepareOpen(id: string, active: () => boolean): Promise<(() => EdBuffer) | false>;
  startAgenda(): Promise<{ today: BrainStartTask[]; next: BrainStartTask[] } | null>;
};

type BrainFields = Record<string, unknown>;
type BrainVia = 'program' | 'edwind';
/* BASE is what a save on top gives. BODY holds the document, or only the fields that were asked for. */
interface BrainRow { id: string; title: string; place: string; at: string; tags: string[]; base: number; body: BrainFields; by: string; made: string; gone: boolean }
/* SECTION is Backlinks, Links or Thread; TARGET what the link opens, null for one that leads nowhere yet. */
interface BrainLink { section: string; target: string | null; title: string; note: string }
/* TEXT is a file's, or NOTEXT says why it has none. */
interface BrainNode extends BrainRow { text: string; noText: string; links: BrainLink[] }
interface BrainError { kind: 'missing' | 'unavailable' | 'refused' | 'conflict'; report: string; unknown: boolean; more?: unknown }
/* NOTETAGS: the tags this machine has set for its owner's new notes. */
type BrainReply = { via: BrainVia; value: unknown; noteTags?: string[]; error?: undefined } | { via: BrainVia; value?: undefined; noteTags?: undefined; error: BrainError };
/* A document being written: BASE 0 until it is saved, VIEW its fields as they were read, and LOST what was sent
   without an answer. */
interface BrainDraft { id: string; base: number; view: BrainFields; lost: BrainFields[] }
/* The document an editable buffer holds; one of the journal shows its text alone. */
interface BrainNoteDraft extends BrainDraft { title: string; journal?: BrainJournalDraft }
/* ALSO says what somebody else changed beside it, '' for nothing. NOW, after a conflict, is what was to be saved
   with those other changes in it. */
type BrainPut = { kind: 'saved' | 'unchanged'; also: string; apart?: Omit<BrainDraft, 'id'> } | { kind: 'unknown' | 'refused' | 'unavailable'; report: string } |
  { kind: 'conflict'; report: string; now: BrainFields };
/* A document tagged issue. TAGS leaves that tag out; VIEW is what was read of its fields. */
interface BrainTask { id: string; ref: string; title: string; tags: string[]; by: string; base: number; view: BrainFields }
interface BrainJournalDraft {
  readonly date: string; readonly tz: string; readonly tag: string | false; readonly requiredTags: string[]; multiple?: boolean;
}
type BrainCancel = (cancel: () => void) => void;

/* What the dashboard (brain-status.ts) asks of brain.ts. */
interface BrainStatusApi {
  enabled(): boolean;
  identity(onCancel?: BrainCancel): Promise<string>;
  openTasks(onCancel?: BrainCancel): Promise<BrainTask[]>;
  doneTasks(limit: number, onCancel?: BrainCancel): Promise<BrainTask[]>;
  notes(limit: number, onCancel?: BrainCancel): Promise<BrainRow[]>;
  /* The tasks of the days before and on DAY, in the agenda's order. */
  upTo(tasks: BrainTask[], day: string): BrainTask[];
  inOrder(tasks: BrainTask[]): BrainTask[];
  node(ref: string): Promise<BrainNode>;
  /* TASK with FIELDS, as changeFields gives them. */
  changed(task: BrainTask, fields: BrainFields): BrainTask;
  /* Make that change: the task as second-brain has it then, and what somebody else changed beside it. */
  change(task: BrainTask, fields: BrainFields): Promise<{ task: BrainTask; also: string }>;
  stateOf(task: BrainTask): string;
  /* A task change's fields from Scheme, bounded; TEXT is the longest title. */
  fields(x: SchemeValue): BrainFields;
  TEXT: number;
  showLinks(name: string, title: string, links: BrainLink[]): EdBuffer;
  oneLine(value: string): string;
}

(function () {
'use strict';
const { L, Ed, EvilCore: EC, Notes, Markdown } = globalThis, E = Ed.E, H = Ed.hooks;
const { intern, signal } = L;
const cur = () => E.current;
const { bol, eol, lineNoB, lineStartB } = Ed;
const isObj = (x: unknown): x is BrainFields => !!x && typeof x === 'object' && !Array.isArray(x);

/* ---------- asking ---------- */
const attached = () => !!(Ed.sync && Ed.sync.started);
const useProgram = () => !!Ed.host.runProgram && (!attached() || L.get('brain-program') !== false);
const hasBrain = () => useProgram() || attached();
const NO_BRAIN = 'This frame cannot run the second-brain program. Use desktop `edwin`, or a frame attached to edwind.';
function requireBrain() { if (!hasBrain()) signal('user-error', NO_BRAIN); }

/* The native process primitive: strings and argv go in, a Scheme vector of status and text comes out. */
if (Ed.host.kind === 'native') L.D('%brain-spawn', 'PROGRAM ARGS INPUT TIMEOUT CANCEL',
  'Run PROGRAM directly, capturing stdout and stderr (internal).',
  async ([program, args, input, ms, cancel]: SchemeValue[]) => {
    if (Ed.proc.replaying()) return signal('process-error', 'Cannot start a process while replaying the daemon image.');
    const run = Ed.host.runProgram;
    if (!run) return signal('user-error', NO_BRAIN);
    const result = await run(L.S.str(program), L.arr(args).map(x => L.S.str(x)), input === false ? null : L.S.str(input),
      Math.max(1, Math.round(L.S.num(ms))), undefined,
      cancel === false ? undefined : stop => { L.apply(cancel, [() => { stop(); return false; }]); });
    return [intern(result.status), result.code ?? false, result.stdout, result.stderr, result.error ?? '',
      result.stdoutTruncated === true];
  });

/* A title on one line: a line break or a control character would break a candidate or a heading, and one that
   turns the direction of text would draw a line as another. */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();

/* What the service said, {code, answer}; WRITE: something may have been saved when the answer does not say. */
function said(x: unknown, via: BrainVia, write: boolean): BrainReply {
  if (!isObj(x) || typeof x.code !== 'number') return { via, error: { kind: 'unavailable', report: 'second-brain gave an answer that cannot be read', unknown: write } };
  const { code, answer } = x;
  if (code >= 200 && code < 300) return { via, value: answer, noteTags: tagsOf(x.note_tags) };
  const report = isObj(answer) && typeof answer.error === 'string' && answer.error ? oneLine(answer.error) : `second-brain refused this (${code})`;
  const refused = code >= 400 && code < 500;
  return { via, error: { kind: code === 409 ? 'conflict' : refused ? 'refused' : 'unavailable', report, unknown: write && !refused, more: isObj(answer) ? answer.more : undefined } };
}
interface AskOptions { onCancel?: BrainCancel; maxMs?: number; via?: BrainVia }
async function askProgram(method: string, path: string, body: unknown, o: AskOptions): Promise<BrainReply> {
  const write = method !== 'GET', via = 'program', { onCancel, maxMs } = o;
  const lost = (report: string): BrainReply => ({ via, error: { kind: 'unavailable', report, unknown: write } });
  let result: SchemeValue[];
  try {
    result = L.S.vec(await L.call('%brain-request', [method, path, write ? JSON.stringify(body) : false,
      onCancel ? ([fn]: SchemeValue[]) => { onCancel(() => { L.apply(fn); }); return false; } : false, maxMs ?? false]));
  } catch (e) { return lost(L.S.liveErrorMessage(e)); }
  const problem = L.call('%brain-diagnostic', result.slice(0, 5));
  if (typeof problem === 'string') {
    const missing = result[0] === intern('missing');
    return { via, error: { kind: missing ? 'missing' : 'unavailable', report: problem, unknown: write && !missing } };
  }
  if (result[5]) return lost('second-brain’s answer is too long (4 MiB at most)');
  try { return said(JSON.parse(result[2] as string), via, write); }
  catch { return lost('second-brain gave an answer that cannot be read'); }
}
async function askEdwind(method: string, path: string, body: unknown): Promise<BrainReply> {
  const via = 'edwind', write = method !== 'GET';
  if (!attached()) return { via, error: { kind: 'unavailable', report: NO_BRAIN, unknown: false } };
  const r = await Ed.sync.call({ cmd: 'brain-request', args: [write ? { method, path, body } : { method, path }] });
  if (!r.error) return said(r.value, via, write);
  const { condition, report, unsent, unknownOutcome } = r.error;
  return { via, error: { kind: condition === 'brain-refused' ? 'refused' : 'unavailable',
    report: unsent || condition === 'offline' ? 'edwind is offline; reconnect to it' : report || condition,
    // A call cut off by a closed connection may have been sent; one made while offline was not.
    unknown: write && !unsent && (unknownOutcome === true || condition === 'disconnected') } };
}
/* One request. VIA keeps a write on the way whose key was looked at before it. Only a default program that is not
   installed makes an attached frame ask edwind instead: nothing was sent then. */
async function ask(method: 'GET' | 'POST', path: string, body?: unknown, o: AskOptions = {}): Promise<BrainReply> {
  if (o.via === 'edwind' || !o.via && !useProgram()) return askEdwind(method, path, body);
  const r = await askProgram(method, path, body, o);
  return !o.via && r.error?.kind === 'missing' && L.get('brain-program') === 'second-brain' && attached() ? askEdwind(method, path, body) : r;
}
function answered(r: BrainReply): unknown {
  if (r.error) throw new L.SchemeError(r.error.kind === 'refused' || r.error.kind === 'conflict' ? 'brain-refused' : 'user-error', r.error.report, []);
  return r.value;
}
type Query = Record<string, string | number | string[]>;
const query = (path: string, q: Query) => path + '?' + Object.entries(q)
  .flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map(x => `${k}=${encodeURIComponent(x)}`)).join('&');
const words = (x: unknown): string[] => (Array.isArray(x) ? x : []).filter((t): t is string => typeof t === 'string');
const tagsOf = (x: unknown) => words(x).map(oneLine).filter(t => t);
const text = (x: unknown) => (typeof x === 'string' ? x : '');
function rowOf(r: unknown): BrainRow {
  if (!isObj(r) || typeof r.id !== 'string' || !r.id) return signal('user-error', 'second-brain gave something that is not a document');
  return { id: r.id, title: text(r.title), place: text(r.place), at: text(r.at), tags: tagsOf(r.tags), base: typeof r.base === 'number' ? r.base : 0,
    body: isObj(r.body) ? r.body : {}, by: text(r.made_by), made: text(r.made_at), gone: r.gone === true };
}
const PAGE = 1000;
/* At most MOST rows of what Q finds, and whether there are more. */
async function find(q: Query, most: number, o?: AskOptions): Promise<{ rows: BrainRow[]; more: boolean }> {
  const rows = new Map<string, BrainRow>();
  for (let skip = 0; ;) {
    const limit = Math.min(PAGE, most + 1 - skip), v = answered(await ask('GET', query('/v1/find', { ...q, limit, ...(skip ? { skip } : {}) }), undefined, o));
    if (!isObj(v) || !Array.isArray(v.found)) return signal('user-error', 'second-brain did not give a list');
    // Something added while the pages are read moves rows to the next page: each is taken once.
    for (const r of v.found.map(rowOf)) rows.set(r.id, r);
    skip += v.found.length;
    if (v.found.length < limit || skip > most) return { rows: [...rows.values()].slice(0, most), more: skip > most };
  }
}
function linksOf(v: BrainFields): BrainLink[] {
  const list = (x: unknown) => (Array.isArray(x) ? x : []).filter(isObj);
  const note = (field: string, tags: unknown) => [field === 'text' ? '' : field.replace(/_/g, ' '), tagText(tags)].filter(Boolean).join(' · ');
  return [
    ...list(v.linked_by).map(l => ({ section: 'Backlinks', target: `id:${text(l.id)}`, title: text(l.title), note: note(text(l.field), l.tags) })),
    ...list(v.links).map(l => {
      const [id] = words(l.is), written = text(l.written);
      return { section: 'Links', target: id ? `id:${id}` : /^https?:/i.test(written) ? written : null, title: text(l.title) || written,
        note: note(text(l.field), l.tags) || (id || /^https?:/i.test(written) ? '' : 'nothing there yet') };
    }),
    ...list(v.thread).map(l => ({ section: 'Thread', target: `id:${text(l.id)}`, title: text(l.title), note: note('text', l.tags) })),
  ].map(l => ({ ...l, title: oneLine(l.title) || l.target?.replace(/^id:/, '') || '(no title)' }));
}
const nodeOf = (v: unknown): BrainNode => ({ ...rowOf(v), text: text((v as BrainFields).text), noText: text((v as BrainFields).no_text), links: linksOf(v as BrainFields) });
const showPath = (ref: string) => `/v1/show/${encodeURIComponent(ref)}`;
const node = async (ref: string, o?: AskOptions) => nodeOf(answered(await ask('GET', showPath(ref), undefined, o)));
/* The key that asks: its name, the tags that hide what carries them and that it sees, and the way it was asked. */
async function identity(o?: AskOptions) {
  const r = await ask('GET', '/v1/whoami', undefined, o), v = answered(r);
  if (!isObj(v) || !isObj(v.key) || typeof v.key.name !== 'string' || !isObj(v.hiding)) return signal('user-error', 'second-brain did not say whose key this is');
  const unseen = words(v.does_not_see);
  return { name: v.key.name, hiding: new Set(Object.keys(v.hiding).filter(t => !unseen.includes(t))), via: r.via, noteTags: r.noteTags ?? [], value: v };
}
const NOTE_SCHEME = 'markdown-id';
function noteRefAt(b: EdBuffer) {
  if (b.brainNote?.base) return b.brainNote.id;
  const id = Notes.idAtPoint(b);
  return id ? `${NOTE_SCHEME}:${id}` : null;
}
/* The document with the title or name TITLE; with several, the first second-brain names. */
async function noteTitled(title: string) {
  if (!hasBrain()) return null;
  const r = await ask('GET', showPath(title));
  if (!r.error) return rowOf(r.value).id;
  const several = r.error.kind === 'conflict' && isObj(r.error.more) && Array.isArray(r.error.more.found) ? r.error.more.found.map(rowOf) : [];
  if (several.length) { Ed.message(`${several.length} documents have the name ${oneLine(title)}; this is one of them`); return several[0].id; }
  return r.error.kind === 'refused' ? null : signal('user-error', r.error.report);
}

/* ---------- saving ---------- */
/* A value as text that is the same for the same fields in any order. */
const canon = (x: unknown): string => JSON.stringify(x ?? null, (_, v) => (isObj(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
/* second-brain sorts tags, and an empty text is as none. */
const plainField = (k: string, x: unknown) => canon(k === 'tags' ? [...new Set(words(x))].sort() : k === 'text' && x === '' ? null : x);
const same = (k: string, a: unknown, b: unknown) => plainField(k, a) === plainField(k, b);
const brief = (x: unknown) => { const t = oneLine(typeof x === 'string' ? x : x === null || x === undefined ? 'nothing' : JSON.stringify(x)); return t.length > 60 ? t.slice(0, 60) + '…' : t; };
const fresh = (): BrainDraft => ({ id: crypto.randomUUID(), base: 0, view: {}, lost: [] });
/* Save NOW, all fields of draft D, as the fields that differ from those read; D.view is then what second-brain has.
   Somebody else's change to other fields is no conflict and is taken over; one to the same field is, but tags put
   on and taken off by both are joined. A change of tags stops a new text once, as it may have opened a private
   document. A conflict moves D on to what second-brain has now, so that a save after it goes on top; after any other failure
   D is as it was. A write whose answer was lost may be sent again: second-brain takes a new document's ID once, and a change
   only on the state it was made from. D.lost tells our own earlier write from somebody else's, and while it is not
   empty, what second-brain has is read even when there is nothing to send. APART, with a save that took over changes, is the
   state for a draft that does not show them: a save from it meets them again. */
async function put(d: BrainDraft, now: BrainFields, via?: BrainVia): Promise<BrainPut> {
  const sent = now, before = { base: d.base, view: d.view, lost: [...d.lost] };
  const failed = (r: BrainPut): BrainPut => {
    Object.assign(d, before, { lost: [...before.lost, ...d.lost.filter(x => !before.lost.includes(x))] });
    return r;
  };
  const saved = (kind: 'saved' | 'unchanged'): BrainPut => ({ kind, also, ...(also ? { apart: { base: stale, view: sent, lost: [{}] } } : {}) });
  let also = '', stale = d.base;
  for (let turn = 0; turn < 5; turn++) {
    const create = !d.base, set: BrainFields = {};
    for (const k of new Set([...Object.keys(d.view), ...Object.keys(now)])) if (!same(k, d.view[k], now[k])) set[k] = now[k] ?? null;
    const nothing = !create && !Object.keys(set).length;
    if (nothing && !d.lost.length) return saved(turn ? 'saved' : 'unchanged');
    const r = nothing ? null : await ask('POST', '/v1/save', create ? { id: d.id, body: set } : { ref: d.id, base: d.base, set }, { via });
    if (r && !r.error) {
      const change = isObj(r.value) && r.value.change;
      if (typeof change !== 'number') { d.lost.push(set); return failed({ kind: 'unknown', report: 'second-brain did not say what it saved' }); }
      // A document made by an earlier request may have been changed since: CHANGE is then not of what was sent.
      const again = create && (r.value as BrainFields).same === true;
      Object.assign(d, { base: change, view: now, lost: again ? [...d.lost, {}] : [] });
      if (again) continue;
      return saved('saved');
    }
    const { kind, report, unknown, more } = r?.error ?? { kind: 'conflict', report: 'second-brain does not have this document any more', unknown: false };
    if (unknown) d.lost.push(set);
    if (kind !== 'conflict') return failed({ kind: unknown ? 'unknown' : kind === 'refused' ? 'refused' : 'unavailable', report });
    let body = isObj(more) && isObj(more.body) ? more.body : null, change = isObj(more) && typeof more.change === 'number' ? more.change : 0;
    if (!body || !change) {
      const v = await ask('GET', showPath(d.id), undefined, { via });
      if (v.error?.kind === 'unavailable') return failed({ kind: 'unavailable', report: v.error.report });
      if (v.error || !isObj(v.value) || v.value.gone === true) return failed({ kind: 'refused', report });
      ({ body, base: change } = rowOf(v.value));
      if (!change || !nothing && change === d.base) return failed({ kind: 'refused', report });
    }
    const newest = body, ours = (k: string) => d.lost.some(x => Object.hasOwn(x, k) && same(k, newest[k], x[k]));
    const theirs = [...new Set([...Object.keys(d.view), ...Object.keys(newest)])].filter(k => !same(k, newest[k], d.view[k]) && !same(k, newest[k], now[k]) && !ours(k));
    const clash = theirs.filter(k => k !== 'tags' && Object.hasOwn(set, k)), beside = theirs.filter(k => !clash.includes(k));
    const said = (ks: string[]) => ks.map(k => (k === 'text' ? 'the text' : `${k} is now ${brief(newest[k])}`)).join(', ');
    const was = words(d.view.tags), mine = words(now.tags);
    now = { ...now };
    for (const k of beside) if (k === 'tags') now.tags = [...new Set([...words(newest.tags).filter(t => mine.includes(t) || !was.includes(t)), ...mine.filter(t => !was.includes(t))])];
      else if (Object.hasOwn(newest, k)) now[k] = newest[k]; else delete now[k];
    if (d.base !== change) stale = d.base;
    Object.assign(d, { base: change, view: newest, lost: [] });
    if (clash.length || beside.includes('tags') && !same('text', now.text, newest.text)) return { kind: 'conflict', report: `Changed there meanwhile: ${said(theirs)}`, now };
    if (beside.length) also += `; changed there meanwhile: ${said(beside)}`;
  }
  return failed({ kind: 'unavailable', report: 'second-brain’s document changes too fast; save again' });
}
/* Make a document at once and return its ID. The same request is sent again when the answer is lost. */
async function create(body: BrainFields, via?: BrainVia): Promise<BrainDraft> {
  const d = fresh();
  let r = await put(d, body, via);
  if (r.kind === 'unknown') r = await put(d, body, via);
  return 'report' in r ? signal('user-error', r.kind === 'unknown' ? `${r.report}; it may have been made: look for it before making it again` : r.report) : d;
}
/* The tags a new note starts with: MORE, those of brain-note-tags, and what the machine that asks has set for them. */
async function noteTags(more: string[]) {
  const own = L.get('brain-note-tags');
  if (!L.isList(own) || !L.arr(own).every(t => typeof t === 'string')) return signal('user-error', 'Set brain-note-tags to a list of tag strings');
  let { via, noteTags: set } = await identity();
  if (via === 'edwind') {
    const r = await Ed.sync.call({ cmd: 'brain-note-tags', args: [] });
    if (r.error) return signal('user-error', r.error.report || r.error.condition);
    set = tagsOf(r.value);
  }
  return [...new Set([...more, ...L.arr(own) as string[], ...set])];
}

/* ---------- a document as text ---------- */
/* The fields between lines of ---, one a line: a string as it is when it reads back as itself, tags as words, and
   anything else as JSON. The text follows after an empty line. */
const HEAD_KEY = /^[^\s:"#-](?:[^:\n]*[^\s:])?$/;
const plainWords = (x: unknown): x is string[] => Array.isArray(x) && x.length > 0 && x.every(t => typeof t === 'string' && /^[^\s,"[\]]+$/.test(t));
const json = (s: string): { value: unknown } | null => { try { return { value: JSON.parse(s) }; } catch { return null; } };
function fieldText(k: string, v: unknown) {
  if (k === 'tags' && plainWords(v)) return v.join(' ');
  const plain = typeof v === 'string' && v && v === v.trim() && !/[\n\r\u2028\u2029]/.test(v) && !/^["[{]/.test(v) && (k === 'title' || !json(v));
  return plain ? v : JSON.stringify(v).replace(/[\u2028\u2029]/g, c => (c === '\u2028' ? '\\u2028' : '\\u2029'));
}
function render(body: BrainFields) {
  const { title, tags, text: t, ...rest } = body;
  const fields = Object.entries({ title, tags, ...rest }).filter(([, v]) => v !== undefined && v !== null);
  const head = ['---', ...fields.map(([k, v]) => `${HEAD_KEY.test(k) ? k : JSON.stringify(k)}: ${fieldText(k, v)}`), '---', '', ''].join('\n');
  return { head: head.length, text: head + text(t) };
}
function parse(s: string): BrainFields {
  const lines = s.split('\n'), end = lines[0].trimEnd() === '---' ? lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---') : -1;
  if (end < 0) return signal('user-error', 'The fields stand between two lines of ---, the first at the top');
  const out: BrainFields = {};
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const m = /^("(?:[^"\\]|\\.)*"|[^\s:"#-][^:]*):(?:\s+(.*))?$/.exec(line), bad = (why: string) => signal('user-error', `Line ${i + 1}: ${why}`);
    if (!m) return bad('not a field (name: value)');
    const k = m[1].startsWith('"') ? text(json(m[1])?.value) : m[1].trimEnd(), v = (m[2] ?? '').trim();
    if (!k || k === 'text') return bad('the text stands below the fields');
    if (Object.hasOwn(out, k)) return bad(`${k} is there twice`);
    if (!v) { out[k] = undefined; continue; }
    const read = k === 'title' && !v.startsWith('"') ? { value: v } : json(v);
    if (k === 'tags' && !(read && Array.isArray(read.value))) out[k] = v.replace(/^\[|\]$/g, '').split(/[\s,]+/).filter(Boolean);
    else if (read) out[k] = read.value;
    else if (/^["[{]/.test(v)) return bad(`${k} is not readable as JSON`);
    else out[k] = v;
  }
  const below = lines.slice(end + 1);
  if (below.length > 1 && below[0] === '') below.shift();
  if (below.length > 1 || below[0]) out.text = below.join('\n');
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined && v !== null));
}

/* ---------- second-brain sessions for Scheme ---------- */
const tagText = (x: unknown) => { const ts = tagsOf(x); return ts.length ? `:${ts.join(':')}:` : ''; };
/* Keep labels on one line, with brackets replaced so they cannot terminate a Markdown link. */
const linkText = (s: string) => oneLine(s).replace(/\[/g, '(').replace(/\]/g, ')');
const brainLink = (s: string, ref: string) => `[${linkText(s) || ref}](id:${ref})`;
const LIMIT = 50;
/* What answers to Q as it is typed: titles and names with words that begin so (NAMED), then what has its words in
   the text. With nothing typed, what changed last. */
interface BrainHit extends BrainRow { named: boolean }
async function titles(q: string, limit: number, o?: AskOptions): Promise<BrainHit[]> {
  const t = q.trim(), stops: (() => void)[] = [], onCancel = (stop: () => void) => { stops.push(stop); };
  o?.onCancel?.(() => { for (const stop of stops) stop(); });
  const read = (by: Query) => ask('GET', query('/v1/find', { ...by, limit }), undefined, { ...o, ...(o?.onCancel ? { onCancel } : {}) }).then(answered);
  const lists = await Promise.all(t ? [read({ title: t }), read({ words: t })] : [read({})]);
  const rows = new Map<string, BrainHit>();
  lists.forEach((v, i) => { for (const r of isObj(v) && Array.isArray(v.found) ? v.found.map(rowOf) : []) if (!rows.has(r.id)) rows.set(r.id, { ...r, named: i === 0 }); });
  return [...rows.values()].slice(0, limit);
}
/* An opaque session for Scheme: its frame, the route generation when it was attached, the serial of its
   last query and the stops of its pending reads. Nothing Scheme passes selects a route or a credential. */
interface BrainSession { frame: object; generation: number; serial: number; stops: Set<() => void>; detached: boolean; __print(): string }
const sessions = new WeakSet<object>(), attachedSessions = new Set<BrainSession>();
let routeKey = '', routeGeneration = 0;
function generation() {
  const key = `${useProgram()} ${attached()} ${JSON.stringify(L.get('brain-program'))}`;
  if (key !== routeKey) { routeKey = key; routeGeneration++; }
  return routeGeneration;
}
const sessionOf = (x: SchemeValue) => (sessions.has(x as object) ? x as unknown as BrainSession : signal('wrong-type-argument', 'Expected a second-brain session', x));
const frameLive = (f: object) => f === E.implicit || E.frames.includes(f as EdFrame);
const sessionLive = (s: BrainSession) => !s.detached && frameLive(s.frame) && s.generation === generation();
function detach(s: BrainSession) { s.detached = true; attachedSessions.delete(s); for (const stop of [...s.stops]) stop(); }
// The host ends a session when its frame goes: its reads are rejected and their processes stopped.
Ed.onFrameEvent(() => { for (const s of attachedSessions) if (!frameLive(s.frame)) detach(s); });
const ended = () => new L.SchemeError('thread-cancelled', 'The second-brain session has ended', []);
const validRef = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 300 && !/[\x00-\x1f\x7f]/.test(x);
const rowData = (r: BrainHit): SchemeValue => [r.id, r.title, r.place, L.listOf(r.tags), r.named];
const nodeData = (n: BrainNode): SchemeValue => [n.id, n.title, n.links.slice(0, 1000).map(l => [l.section, l.target ?? false, l.title, l.note])];
L.D('brain-attach', '[FRAME]', 'A second-brain session for FRAME, the current frame by default, or the symbol unavailable.', ([f]: SchemeValue[]) => {
  const frame = L.absent(f) ? E.frame ?? E.implicit : f as object;
  if (!frame || !frameLive(frame)) return signal('wrong-type-argument', 'Expected a live frame', f);
  if (!hasBrain()) return intern('unavailable');
  const s: BrainSession = { frame, generation: generation(), serial: 0, stops: new Set(), detached: false, __print: () => '#<brain-session>' };
  sessions.add(s); attachedSessions.add(s);
  return s as unknown as SchemeValue;
});
L.D('brain-detach', 'SESSION', 'End SESSION and cancel its pending reads. Detaching twice does nothing.', ([s]: SchemeValue[]) => { detach(sessionOf(s)); return false; });
L.D('brain-session-state', 'SESSION', 'The route generation and last request serial of SESSION as #(GENERATION SERIAL), or #f once it has ended.',
  ([x]: SchemeValue[]) => { const s = sessionOf(x); return sessionLive(s) ? [s.generation, s.serial] : false; });
L.D('brain-query', 'SESSION QUERY', 'A future of #(GENERATION SERIAL RECORDS) for QUERY: #(titles TEXT LIMIT) gives rows #(ID TITLE PLACE TAGS NAMED?), NAMED? #f for one with TEXT only in its text, #(node REF) one #(ID TITLE LINKS) with links #(SECTION TARGET-or-#f TITLE NOTE), SECTION Backlinks, Links or Thread.',
  ([x, q]: SchemeValue[]) => {
    const s = sessionOf(x);
    if (!sessionLive(s)) throw ended();
    const parts = Array.isArray(q) ? q : [], [what, a, limit] = parts;
    let run: (onCancel: BrainCancel) => Promise<SchemeValue>;
    if (what === intern('titles') && parts.length === 3 && typeof a === 'string' && a.length <= 4096 && Number.isInteger(limit) && (limit as number) >= 1 && (limit as number) <= 200)
      run = async onCancel => (await titles(a, limit as number, { onCancel })).map(rowData);
    else if (what === intern('node') && parts.length === 2 && validRef(a))
      run = async onCancel => [nodeData(await node(a, { onCancel }))];
    else return signal('wrong-type-argument', 'Expected #(titles TEXT LIMIT) or #(node REF)', q);
    const serial = ++s.serial, gen = s.generation;
    let done = false, stopReads: (() => void) | undefined, fail!: (e: unknown) => void;
    const finish = () => { done = true; s.stops.delete(stop); };
    const stop = () => { if (done) return; finish(); stopReads?.(); fail(ended()); };
    const pending = new Promise<SchemeValue>((resolve, reject) => {
      fail = reject;
      run(cancel => { if (done) cancel(); else stopReads = cancel; }).then(
        records => { if (done) return; finish(); if (sessionLive(s)) resolve([gen, serial, records]); else reject(ended()); },
        e => { if (!done) { finish(); reject(e); } });
    });
    s.stops.add(stop);
    return EdPool.futureFromPromise(pending, stop);
  });
/* Call CALLBACK with editor I/O after MS milliseconds of rest; return the thunk that cancels it. */
L.D('%brain-debounce', 'MS CALLBACK', 'Schedule CALLBACK with background editor I/O after MS milliseconds; return its cancelling thunk (internal).', ([ms, callback]: SchemeValue[]) => {
  const timer = setTimeout(() => { void Ed.callWithEditorIO(callback, [], 'background').catch(e => Ed.message(Ed.errorText(e))); }, L.S.num(ms));
  return () => { clearTimeout(timer); return false; };
});
/* The node picker's minibuffer. Scheme owns the rows, labels, questions and which reply is current; PUBLISH
   installs labels only while this reader is live in its frame, and a moved highlight stays on its node's ID. What
   second-brain gave for the text that stands there is not filtered again. A row that has it only in its text is taken when
   the highlight is moved onto it. Returns #(TEXT ROW MOVED?), with ROW #f for text that names no shown row. */
Ed.blockingEditorPrimitive('%brain-read-node', 'PROMPT INITIAL LABELS ROWS CHANGE ANNOTATE EXIT', 'Read a second-brain node in the minibuffer, starting with LABELS for ROWS (internal).', async ([prompt, initial, ls, rows, change, annotate, exit]) => {
  const owner = E.frame, shown = new Map<string, SchemeValue>();
  let labels: string[] = [], moved = false, first = 0, answered = L.S.str(initial);
  const mini = () => (E.frame === owner && E.mini?.opts === opts && !E.mini.done ? E.mini : null);
  const idOf = (label: string | null) => label !== null && (shown.get(label) as SchemeValue[] | undefined)?.[0];
  const isNamed = (label: string | undefined) => label === undefined || (shown.get(label) as SchemeValue[] | undefined)?.[4] !== false;
  const install = (ls: SchemeValue, rows: SchemeValue) => {
    if (!Array.isArray(ls) || !Array.isArray(rows) || ls.length !== rows.length || !ls.every(l => typeof l === 'string'))
      return signal('wrong-type-argument', 'Expected labels and their rows');
    labels = ls as string[]; shown.clear(); labels.forEach((l, i) => shown.set(l, rows[i]));
  };
  const publish = ([ls, rows]: SchemeValue[]) => {
    const m = mini();
    if (!m) return false;
    const c = m.cache, held = c && moved && m.index < c.length ? idOf(c[m.index]) : false;
    install(ls, rows);
    m.cache = null; m.scroll = 0; answered = E.minibuf.text;
    const now = Ed.miniCandidates(), at = held ? now.findIndex(l => idOf(l) === held) : -1;
    first = isNamed(now[0]) ? 0 : -1; moved = at >= 0; m.index = moved ? at : first;
    Ed.scheduleRender();
    return false;
  };
  install(ls, rows);
  const flash = ([text]: SchemeValue[]) => { if (mini()) { E.miniFlash = ` [${L.S.str(text)}]`; Ed.scheduleRender(); } return false; };
  const opts: EdMiniOpts = { kind: 'brain-node', keepOrder: true, query: t => t.toLowerCase(),
    label: l => l, match: l => `${l} ${answered}`, group: l => (isNamed(l) ? 0 : 1),
    annotate: l => L.S.str(L.apply(annotate, [shown.get(l) ?? false])),
    onChange: text => { first = 0; L.apply(change, [text, publish, flash]); },
    onOpen: () => { if (!isNamed(Ed.miniCandidates()[0])) E.mini!.index = first = -1; },
    onSelect: c => { moved = c !== null && E.mini!.index !== first; },
    onExit: () => { L.apply(exit, []); } };
  const text = await Ed.readMini(L.S.str(prompt), L.S.str(initial), () => labels, opts);
  return [text, shown.get(text) ?? false, moved];
});

/* ---------- a document as a buffer ---------- */
/* TEXT in the read-only second-brain buffer B. */
function show(b: EdBuffer, text: string) {
  if (b.mode !== 'second-brain-mode') Ed.switchMajorMode(b, 'second-brain-mode');
  b.readOnly = true; b.evilState = 'motion';
  if (b.text !== text) { b.text = text; b.pt = Math.min(b.pt, b.rope.length); b.modified = false; Ed.clearUndo(b); }
}
/* A heading for each section of LINKS with their number, and a list item for each. */
function linkLines(links: BrainLink[]) {
  const out: string[] = [];
  for (const section of new Set(links.map(l => l.section))) {
    const ls = links.filter(l => l.section === section);
    if (out.length) out.push('');
    out.push(`## ${section} (${ls.length})`, ...ls.map(l => `- ${l.target ? `[${linkText(l.title)}](${l.target})` : l.title}${l.note ? ` · ${oneLine(l.note)}` : ''}`));
  }
  return out;
}
/* A record to read: its title, where it is, its plain fields, its text and its links. */
function recordText(n: BrainNode) {
  const { title: _, tags: __, text: written, ...rest } = n.body;
  const fields = Object.entries(rest).filter(([, v]) => v !== null && v !== '').map(([k, v]) => `${oneLine(k)}: ${oneLine(typeof v === 'string' ? v : JSON.stringify(v))}`);
  const body = (text(written) || n.text || n.noText && `(no text: ${oneLine(n.noText)})`).trimEnd();
  return [`# ${oneLine(n.title) || n.id}`, '', [n.gone ? 'taken away' : '', n.place, tagText(n.tags)].filter(Boolean).join(' · '), ...(n.at ? [oneLine(n.at)] : []), '',
    ...(fields.length ? [...fields, ''] : []), ...(body ? [body, ''] : []), ...linkLines(n.links)].join('\n').replace(/\n+$/, '') + '\n';
}
const draftOf = (id: string) => E.buffers.find(b => b.brainNote?.id === id);
/* A private, fileless Markdown buffer for draft D, found by its ID and not by its title. */
function noteBuffer(d: BrainNoteDraft, contents: string, at = 0) {
  const b = Ed.freshBuffer(`*second-brain note: ${oneLine(d.title) || d.id}*`);
  Ed.registerBuffer(b);
  Ed.switchMajorMode(b, 'markdown-mode');
  b.text = contents; b.pt = at; Ed.clearUndo(b); Ed.markSaved(b); b.modified = !d.base;
  b.brainNote = d;
  if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
  return b;
}
/* The draft of document N with CONTENTS. One that is open and as it was saved shows what was read now; one with
   changes of its own keeps them and what it was read from. */
function heldDraft(n: BrainNode, contents: string, view: BrainFields, at = 0) {
  const b = draftOf(n.id);
  if (!b) return noteBuffer({ id: n.id, base: n.base, view, lost: [], title: n.title }, contents, at);
  // An answer that was on its way while the draft was saved is older than the draft.
  if (!Ed.lifecycleDirty(b) && !b.saving && n.base >= b.brainNote!.base) {
    if (b.text !== contents) { b.text = contents; b.pt = Math.min(b.pt, b.rope.length); Ed.clearUndo(b); Ed.markSaved(b); }
    Object.assign(b.brainNote!, { base: n.base, view, lost: [], title: n.title });
  }
  return b;
}
/* What opens document N once the window that asked is ready to show it. */
async function prepareNode(n: BrainNode): Promise<() => EdBuffer> {
  if (n.place === 'document' && !n.gone) {
    if (isObj(n.body.journal) && journalDay(n.body.journal.date)) return prepareJournal(n);
    const { head, text: contents } = render(n.body);
    return () => {
      if (draftOf(n.id)?.brainNote!.journal) return signal('user-error', 'This entry is open and is no longer one of the journal; save or kill its buffer first');
      const b = heldDraft(n, contents, parse(contents), head);
      Ed.setWindowBuffer(b); return b;
    };
  }
  return () => {
    const b = Ed.getBufferCreate(`*second-brain: ${oneLine(n.title) || n.id}*`);
    show(b, recordText(n)); b.pt = 0;
    Ed.setWindowBuffer(b); return b;
  };
}
/* The window and tab a command was given in, and whether they are as they were. */
function brainTarget() {
  const frame = E.frame ?? E.implicit, tab = frame.tab, w = frame.sel!, b = w.buffer, input = Ed.inputGeneration();
  return { w, active: () => input === Ed.inputGeneration() && frame === (E.frame ?? E.implicit) &&
    tab === frame.tab && frame.sel === w && E.sel === w && w.buffer === b };
}
async function openNoteLocation(hit: NotesLocation, id: string, served: boolean, active?: () => boolean): Promise<EdBuffer | false> {
  const b = 'buffer' in hit ? hit.buffer : served ? await Ed.sync.visit(hit.path, false, false, { existingOnly: true }) :
    await Ed.openLocalFile(hit.path, false, undefined, false, undefined, false, { existingOnly: true });
  if (active && !active()) return false;
  const pos = b && Ed.bufferLive(b) && !!(b.excerpt?.source ?? b).shared === served ? Notes.idPosition(b, id) : -1;
  if (!b || pos < 0) return signal('user-error', `Note index no longer identifies "${id}" in ${b && b.file || 'its source'}`);
  Ed.setWindowBuffer(b); b.pt = pos;
  if (b.file) H.visited?.(b, b.file, false, true);
  if (pos) { Markdown.reveal(b, pos); E.recenter = 'center'; }
  return b;
}

/* A note file of this session or the notes directory goes before second-brain, and a local copy after it. */
async function open(ref: string, active: () => boolean = brainTarget().active): Promise<EdBuffer | false> {
  const id = ref.startsWith(`${NOTE_SCHEME}:`) ? ref.slice(NOTE_SCHEME.length + 1) : null;
  if (id !== null) {
    const served = Notes.serverFiles(), hit = await Notes.findId(id);
    if (!active()) return false;
    if (hit) return openNoteLocation(hit, id, served, active);
    if (!hasBrain()) return signal('user-error', `Cannot find Markdown note ID "${id}"`);
  }
  requireBrain();
  let n: BrainNode;
  try { n = await node(ref); }
  catch (e) {
    const local = id !== null && attached() ? await Notes.findId(id, true) : null;
    if (!local) throw e;
    if (!active()) return false;
    const b = await openNoteLocation(local, id!, false, active);
    if (b) Ed.message(`${Ed.errorText(e)}: following the ID in ${Ed.fileLabel(b.file ?? b.name)}`);
    return b;
  }
  if (!active()) return false;
  const display = await prepareNode(n);
  return active() && display();
}

/* ---------- the journal ---------- */

function journalDay(s: unknown): s is string {
  if (typeof s !== 'string' || !/^(?!0000)\d{4}-\d\d-\d\d$/.test(s)) return false;
  const t = Date.parse(s);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}
const journalTag = (choice: SchemeValue) => L.call('%brain-journal-hiding-tag', [choice]) as string | false;
const dayOfEntry = (r: BrainRow) => { const d = isObj(r.body.journal) && r.body.journal.date; return journalDay(d) ? d : null; };
const entriesOf = (day: string) => ({ where: JSON.stringify({ journal: { date: day } }), fields: 'journal' });
/* The first entry written for DAY, or for the nearest day before or after it that has one, and how many it has. */
async function journalRow(day: string, dir: string): Promise<{ id: string; many: number } | null> {
  const { rows } = await find(dir === 'day' ? entriesOf(day) : { has: 'journal', fields: 'journal' }, 50000);
  const near = rows.map(r => ({ r, d: dayOfEntry(r) })).filter((x): x is { r: BrainRow; d: string } =>
    x.r.place === 'document' && x.d !== null && (dir === 'day' ? x.d === day : dir === 'next' ? x.d > day : x.d < day));
  if (!near.length) return null;
  const best = near.map(x => x.d).reduce((a, b) => ((dir === 'next') === (a < b) ? a : b));
  const on = near.filter(x => x.d === best).map(x => x.r).sort((a, b) => (a.made < b.made ? -1 : a.made > b.made ? 1 : a.id < b.id ? -1 : 1));
  return { id: on[0].id, many: on.length };
}
async function visitJournal([date, direction]: SchemeValue[]): Promise<SchemeValue> {
  const dir = ['day', 'next', 'previous'].find(s => direction === intern(s)), exact = dir === 'day';
  if (!dir || !(exact ? typeof date === 'string' : date === false)) return signal('wrong-type-argument', 'Expected a calendar date and day, or #f and previous/next');
  const day = exact ? date : cur().brainNote?.journal?.date;
  if (!journalDay(day)) return signal('user-error', exact ? 'Not a journal date in the local time zone' : 'Visit a second-brain journal entry first');
  requireBrain();
  const { active } = brainTarget(), choice = L.get('journal-hiding-tag'), row = await journalRow(day, dir);
  if (!active()) return false;
  if (row) {
    const n = await node(row.id), display = active() && await prepareJournal(n, row.many > 1, choice);
    if (display && active()) display();
    return false;
  }
  if (!exact) return signal('user-error', `No ${dir} second-brain journal entry`);
  let b = E.buffers.find(b => b.brainNote?.base === 0 && b.brainNote.journal?.date === day);
  if (!b) {
    const tz = Ed.host.localTimeZone ? Ed.host.localTimeZone() ?? '' : Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!tz) return signal('user-error', 'Cannot determine the local time zone for this journal entry');
    const tag = journalTag(choice);
    b = noteBuffer({ ...fresh(), title: day, journal: { date: day, tz, tag, requiredTags: tag === false ? [] : [tag] } }, ''); b.modified = false;
  }
  displayJournal(b, !!b.brainNote!.journal!.requiredTags.length, false);
  return false;
}
/* An entry shows its text alone. It keeps the hiding tags it had when it was first opened. */
async function prepareJournal(n: BrainNode, multiple?: boolean, choice: SchemeValue = L.get('journal-hiding-tag')) {
  const { hiding } = await identity(), { date, tz } = n.body.journal as { date: string; tz?: unknown };
  const effective = n.tags.filter(t => hiding.has(t));
  return () => {
    const existing = draftOf(n.id), original = existing?.brainNote!.journal;
    if (existing && original?.date !== date) return signal('user-error', 'This entry is open as another document or day; save or kill its buffer first');
    const j: BrainJournalDraft = original ?? { date, tz: text(tz), tag: journalTag(choice), requiredTags: effective };
    const b = heldDraft(n, text(n.body.text), n.body);
    b.brainNote!.journal = j;
    if (multiple !== undefined) j.multiple = multiple;
    return displayJournal(b, !!effective.length, j.requiredTags.length ? !j.requiredTags.every(t => effective.includes(t)) : j.tag !== false);
  };
}
function displayJournal(b: EdBuffer, hidden: boolean, readOnly: boolean) {
  const j = b.brainNote!.journal!;
  b.readOnly = readOnly;
  Ed.isolateYanks(b);
  const name = `*Journal ${j.date} (${hidden ? 'private' : 'open'}${j.multiple ? '; multiple entries' : ''})*`;
  if (b.name !== name) b.name = L.call('generate-new-buffer-name', [name]) as string;
  Ed.setWindowBuffer(b);
  L.call('second-brain-journal-mode', [1]);
  b.pt = b.rope.length;
  if (b.readOnly) {
    if (E.evil) EC.setState(b, 'motion');
    Ed.message(j.requiredTags.length
      ? `Journal ${j.date}: read-only; the original hiding tags are no longer effective`
      : `Journal ${j.date} is open: read-only. To edit, kill this buffer, set journal-hiding-tag to #f and reopen it.`);
  } else if (E.evil && EC.stateOf(b) !== 'insert' && EC.stateOf(b) !== 'emacs') EC.enterInsert(b, 1, false);
  return b;
}
const visitJournalProc = L.D<SchemeProcedure>('%brain-journal-visit', 'DATE DIRECTION',
  'Visit a journal entry (internal).', visitJournal);
visitJournalProc.gen = function* (args) {
  if (!L.S.canSuspendHere()) return visitJournal(args) as unknown as SchemeValue; // tail result awaited by the command loop
  return (yield new L.S.Block(visitJournal(args), 'the second-brain journal')) as SchemeValue;
};

/* ---------- saving a document ---------- */
const ISSUE = 'issue', CLOSED = ['done', 'cancelled'];
const stamp = () => L.S.str(L.call('notes--format-day', ['%FT%T%z', L.call('decode-wall-time', [L.call('current-time'), intern('local')])]));
/* A task is open until it has a time in resolved: the fields NOW with that in step with the state, where WAS has
   another state. */
function inStep(was: BrainFields, now: BrainFields): BrainFields {
  const over = CLOSED.includes(text(now.state));
  if (same('state', was.state, now.state) || !words(now.tags).includes(ISSUE) || over === !!now.resolved) return now;
  const { resolved: _, ...open } = now;
  return over ? { ...open, resolved: stamp() } : open;
}
/* Make draft B show the document NOW where it shows STANDS, in one edit. */
function writeFields(b: EdBuffer, stands: BrainFields, now: BrainFields) {
  if (canon(stands) === canon(now)) return;
  const { head, text: s } = render(now), kept = same('text', stands.text, now.text);
  Ed.applyBufferEdits(b, [{ pos: 0, del: b.text.length - (kept ? text(stands.text).length : 0), ins: kept ? s.slice(0, head) : s, target: 0 }]);
}
/* What second-brain has now, beside the draft B. The same text shown for the same draft already is left there. */
const comparisonDrafts = new WeakMap<EdBuffer, EdBufferHandle>();
function showConflict(b: EdBuffer, contents: string) {
  if (Ed.windowList().some(w => comparisonDrafts.get(w.buffer)?.source === b && w.buffer.readOnly && !w.buffer.modified && w.buffer.text === contents)) return;
  const j = b.brainNote?.journal ?? captureOwners.get(b)?.journal, label = j ? `*Journal current: ${j.date}*` : `*second-brain current: ${b.name}*`;
  const current = Ed.getBufferCreate(L.call('generate-new-buffer-name', [label]) as string);
  if (j) { current.brainJournalComparison = j; Ed.isolateYanks(current); }
  Ed.switchMajorMode(current, 'markdown-mode');
  current.text = contents; current.pt = 0; current.readOnly = true; current.modified = false;
  Ed.clearUndo(current); comparisonDrafts.set(current, Ed.bufferHandle(b));
  Ed.popToBuffer(current, false);
}
/* The key that writes must see every hiding tag an entry was opened with, and the entry must still carry them. */
async function saveJournal(d: BrainDraft, j: BrainJournalDraft, body: string): Promise<BrainPut> {
  const refuse = (report: string): BrainPut => ({ kind: 'refused', report });
  if (!d.base && !d.lost.length && !body.trim()) return refuse('Write some text before saving a journal entry');
  if (!j.requiredTags.length && j.tag !== false || d.base && !j.requiredTags.every(t => words(d.view.tags).includes(t)))
    return refuse('This journal entry is open or its hiding tags have changed; nothing was sent');
  const { hiding, via } = await identity(), bare = j.requiredTags.find(t => !hiding.has(t));
  if (bare !== undefined) return refuse(`${bare} hides nothing for this second-brain key; nothing was sent`);
  if (d.base) return put(d, { ...d.view, text: body }, via);
  if ((await find(entriesOf(j.date), PAGE, { via })).rows.some(r => r.id !== d.id)) return refuse('A journal entry now exists for this day; reopen it and merge your draft');
  return put(d, { title: j.date, tags: [...new Set(['journal', ...j.requiredTags])], journal: { date: j.date, tz: j.tz }, text: body }, via);
}
/* Save draft B, and have brain-note-save-outcome say what came of it in the frame it was asked in. */
async function saveNote(b: EdBuffer): Promise<false> {
  const d = b.brainNote!, j = d.journal, frame = Ed.frameContext(), label = () => (j ? `journal ${j.date}` : oneLine(d.title) || d.id);
  const present = (fn: () => void) => { const live = frame === E.implicit || E.frames.some(f => f === frame); if (live) Ed.withFrame(frame, fn); return live; };
  if (b.saving) return Ed.userErrorInFrame(frame, `${label()} is already being saved`);
  let r: BrainPut = { kind: 'unchanged', also: '' };
  if (Ed.lifecycleDirty(b)) {
    let now: BrainFields = {};
    if (!j) {
      const stands = parse(b.text);
      now = inStep(d.view, stands);
      writeFields(b, stands, now);
    }
    const written = b.text, was = { base: d.base, view: d.view, lost: [...d.lost] };
    b.saving = true;
    try { r = await (j ? saveJournal(d, j, written) : put(d, now)); } finally { b.saving = false; }
    const still = b.text === written;
    if (!('report' in r)) {
      d.title = text(d.view.title);
      if (still && r.also) {
        if (!j) writeFields(b, now, d.view);
        else if (!same('text', d.view.text, written)) Ed.applyBufferEdits(b, [{ pos: 0, del: written.length, ins: text(d.view.text), target: 0 }]);
      }
      if (still) Ed.markSaved(b);
      else {
        if (r.apart) Object.assign(d, r.apart);
        Ed.invalidateSaved(b); b.modified = true;
      }
    } else if (r.kind === 'conflict') {
      if (still && !j) writeFields(b, now, r.now);
      const seen = present(() => showConflict(b, j ? text(d.view.text) : render(d.view).text));
      if (!still || !seen) Object.assign(d, was);
    } else if (r.kind === 'unknown') { Ed.invalidateSaved(b); b.modified = true; }
    if (r.kind === 'saved' || r.kind === 'unknown') H.brainChanged?.();
  }
  const outcome = [intern(r.kind), label(), 'report' in r ? r.report : r.also];
  present(() => { L.call('brain-note-save-outcome', [b, outcome]); });
  // Whatever Scheme did with it, only a save second-brain took succeeds.
  return 'report' in r ? Ed.userErrorInFrame(frame, `${label()}: ${r.report}`) : false;
}

/* ---------- the commands ---------- */
const refOf = (x: SchemeValue) => (typeof x === 'string' && x.trim() ? x.trim() : null);
const titleOf = (x: SchemeValue) => { const t = typeof x === 'string' ? oneLine(x) : ''; if (!t) signal('user-error', 'No title'); return t; };
const texts = (x: SchemeValue) => { const l = L.isList(x) ? L.arr(x) : []; return l.every(t => typeof t === 'string') ? l as string[] : signal('wrong-type-argument', 'Expected a list of tags', x); };
/* An unhidden, read-only entry opened with a private preference cannot authorize an open copy. */
const copyTags = (j: BrainJournalDraft) => (j.requiredTags.length || j.tag === false ? j.requiredTags : [j.tag]);
function inheritedPrivacy(j: BrainJournalDraft) {
  const tags = copyTags(j);
  return tags.length ? `inherits hiding tags ${tags.join(', ')}` : 'inherits no hiding tags (open journal)';
}
/* BODY, a document made from the journal entry J, with the tags that hide J. */
async function fromJournal(j: BrainJournalDraft, body: BrainFields): Promise<{ body: BrainFields; via: BrainVia }> {
  const required = copyTags(j), { hiding, via } = await identity(), bare = required.find(t => !hiding.has(t));
  if (bare !== undefined) return signal('user-error', `Journal ${j.date}: ${bare} hides nothing for this second-brain key; nothing was created`);
  return { body: { ...body, tags: [...new Set([...words(body.tags), ...required])] }, via };
}
async function openRef([ref]: SchemeValue[]): Promise<SchemeValue> { await open(refOf(ref) ?? signal('user-error', 'No document'), brainTarget().active); return false; }
const openProc = L.D<SchemeProcedure>('%brain-open', 'REF', 'Open the document REF as editable Markdown, or a file or an address as a record (internal).', openRef);
openProc.gen = function* (args) {
  if (!L.S.canSuspendHere()) return openRef(args) as unknown as SchemeValue; // tail result awaited by the command loop
  return (yield new L.S.Block(openRef(args), 'the second-brain document')) as SchemeValue;
};
Ed.blockingEditorPrimitive('%brain-note-draft', 'TITLE TEXT POINT TAGS', 'Show a new document titled TITLE with TEXT and TAGS, from a journal entry also the tags that hide it, and point at POINT in the text; second-brain gets it on its first save (internal).', async ([title, contents, at, tags]) => {
  requireBrain();
  const { w, active } = brainTarget(), name = titleOf(title), j = Notes.journalSource(cur()), own = { title: name, tags: await noteTags(texts(tags)), text: L.S.str(contents) };
  const body = j ? (await fromJournal(j, own)).body : own;
  if (!active()) return false;
  const { head, text: s } = render(words(body.tags).length ? body : { ...body, tags: undefined });
  const b = noteBuffer({ ...fresh(), title: name }, s, Math.min(s.length, head + Math.max(0, L.S.num(at))));
  if (j) Ed.isolateYanks(b);
  Ed.setWindowBuffer(b, w);
  return false;
});
Ed.blockingEditorPrimitive('%brain-note-create', 'TITLE TEXT TAGS', 'Make a document at once and give #(ID TITLE). From a journal entry it takes the tags that hide the entry (internal).', async ([title, contents, tags]) => {
  const j = Notes.journalSource(cur()), name = titleOf(title), body = { title: name, text: L.S.str(contents) };
  const made = j ? await fromJournal(j, { ...body, tags: texts(tags) }) : { body: { ...body, tags: await noteTags(texts(tags)) } as BrainFields, via: undefined };
  return [(await create(made.body, made.via)).id, name];
});
L.D('%brain-require', '', 'An error in a frame that has no way to ask second-brain (internal).', () => { requireBrain(); return false; });
L.D('%brain-journal-privacy', '', 'In a journal entry, #(DATE PRIVACY TAGS): the hiding tags what is made from it inherits, said and listed; elsewhere #f (internal).', () => {
  const j = Notes.journalSource(cur());
  return j ? [j.date, inheritedPrivacy(j), L.listOf(copyTags(j))] : false;
});
L.D('%brain-note-ref', '', 'The second-brain reference of the note at point, or #f (internal).', () => noteRefAt(cur()) ?? false);
Ed.blockingEditorPrimitive('%brain-whoami', '', 'What second-brain says of the key it is asked with, as text (internal).', async () => {
  requireBrain();
  const { value, via } = await identity();
  return `${JSON.stringify(value, null, 2)}\n\nAsked through ${via === 'edwind' ? 'edwind' : 'the second-brain program'}.\n`;
});
L.D('%brain-show', 'BUFFER TEXT', 'Show TEXT in BUFFER, read-only in second-brain-mode (internal).', ([b, s]: SchemeValue[]) => { show(Ed.toBuffer(b), L.S.str(s)); return false; });
L.D('%brain-side-window', 'BUFFER', 'Show BUFFER in a new window on the right that q closes, keeping the selection (internal).', ([b]: SchemeValue[]) => {
  const sel = E.sel!, w = Ed.splitWindow(sel, 'right'); w.popup = true;
  Ed.setWindowBuffer(Ed.toBuffer(b), w); Ed.selectWindow(sel); return false;
});
function linkOnLine(b: EdBuffer) {
  const at = Markdown.linkAt(b, b.pt);
  if (at) return at;
  const r = b.rope, ls = bol(r, b.pt), line = r.slice(ls, eol(r, b.pt));
  for (const m of line.matchAll(/\[|https?:\/\//g)) {
    const link = Markdown.linkAt(b, ls + m.index);
    if (link) return link;
  }
  return null;
}
L.D('%brain-line-link', '', 'The target of the link at point, or of the first link on the line, or #f (internal).', () => linkOnLine(cur())?.target ?? false);
L.D('%brain-select-beside', 'BUFFER', 'Select a window not showing BUFFER, preferring one that is not a popup (internal).', ([b]: SchemeValue[]) => {
  const ws = Ed.windowList().filter(w => w.buffer !== b), w = ws.find(x => !x.popup) || ws[0];
  if (w) Ed.selectWindow(w);
  return false;
});
L.D('%brain-command-level?', '', '#t outside a minibuffer and a recursive edit (internal).', () => !(E.depth > 0 || E.mini));

/* ---------- tasks ---------- */
/* Where the agenda shows a task: SECTION is overdue, dated or next on the week (WHY is due or scheduled, DAY its
   day), list on the open tasks. */
interface AgendaRow { task: BrainTask; section: string; why: string | null; day: string | null }
/* A line of the agenda: its text, the spans of it that have a face (start, end, face) and the row it shows. */
interface AgendaLine { text: string; spans: [number, number, number][]; row?: AgendaRow }
type AgendaView = 'week' | 'list';
/* FROM: the day it was read; UPTO: the last change of second-brain that is in it; ASKED identifies the query in `fills`. */
interface Agenda { view: AgendaView; lines: AgendaLine[]; rows: AgendaRow[]; from: string; more: boolean; upto: number; asked: number; failed: boolean }
interface AgendaRows { rows: AgendaRow[]; more: boolean; from: string; fromFields: SchemeValue; upto: number }
// #f means the agenda created this popup. A rebind (even away and back) ends the return entry.
const agendaReturns = new WeakMap<object, SchemeValue>();
let fills = 0, explicitFills = 0;
interface AgendaLex { ver: number; from: number; to: number; cls: Uint8Array; names: string[] }
const AGENDA = '*Agenda*';
const agendaData = () => Ed.getBuffer(AGENDA)?.agenda as Agenda | undefined;
const DAYS = 7;
/* The most rows Scheme is given; each of their texts is cut at TEXT. */
const MOST = 2000, TEXT = 1024;
const TASK_FIELDS = 'names,state,priority,due,scheduled,waiting_on,trust,resolved';

function taskOf(r: BrainRow, body = r.body): BrainTask {
  return { id: r.id, ref: words(body.names).find(n => /^task:./.test(n)) ?? r.id.replace(/-/g, '').slice(-8), title: r.title, tags: r.tags.filter(t => t !== ISSUE),
    by: r.by === 'owner' ? '' : r.by, base: r.base, view: { ...body, title: r.title, tags: words(body.tags).length ? body.tags : r.tags } };
}
/* The task draft D holds, as it was saved or as second-brain has it. */
const taskMade = (d: BrainDraft, by = '') => taskOf({ id: d.id, title: text(d.view.title), place: 'document', at: '', tags: tagsOf(d.view.tags), base: d.base, body: d.view, by, made: '', gone: false });
const prop = (t: BrainTask, k: string) => oneLine(text(t.view[k]));
const stateOf = (t: BrainTask) => prop(t, 'state') || 'todo';
/* A task as Scheme sees it: #(REF TITLE STATE PRIORITY TAGS TRUST BY DUE SCHEDULED), texts on one line or #f. */
const cut = (x: unknown) => (typeof x === 'string' && x ? oneLine(x.slice(0, TEXT)) : false);
const taskData = (t: BrainTask): SchemeValue => [cut(t.ref), cut(t.title), cut(t.view.state), cut(t.view.priority),
  L.listOf(t.tags.slice(0, 64).map(cut)), cut(t.view.trust), cut(t.by), cut(t.view.due), cut(t.view.scheduled)];
/* The fields of FIELDS, as changeFields gives them, on TASK. */
function changed(task: BrainTask, { add_tags, remove_tags, ...fields }: BrainFields): BrainTask {
  // A title as it was shown, on one line and cut, is no change of it.
  if (fields.title === cut(task.title)) delete fields.title;
  const tags = [...new Set([...words(task.view.tags).filter(t => !words(remove_tags).includes(t)), ...words(add_tags)])];
  const view = inStep(task.view, Object.fromEntries(Object.entries({ ...task.view, ...fields, tags }).filter(([, v]) => v !== null && v !== undefined)));
  return { ...task, title: text(view.title), tags: tagsOf(tags).filter(t => t !== ISSUE), view };
}
const mayHave = (r: { kind: string; report: string }) => (r.kind === 'unknown' ? `${r.report}; it may have been saved` : r.report);
/* Make a change of a task against what was read of it. One second-brain does not take is reported, and is not sent again. */
async function change(task: BrainTask, fields: BrainFields): Promise<{ task: BrainTask; also: string }> {
  const next = changed(task, fields), d: BrainDraft = { id: task.id, base: task.base, view: task.view, lost: [] }, r = await put(d, next.view);
  return 'report' in r ? signal('user-error', mayHave(r)) : { task: taskMade(d, task.by), also: r.also };
}

/* The day of a date, the local one of a time with an offset; null for none. */
function dayOf(x: unknown): string | null {
  const s = text(x), at = /T.*(?:Z|[+-]\d\d:?\d\d)$/.test(s) ? Date.parse(s) : NaN;
  const day = Number.isFinite(at) ? L.S.str(L.call('journal-day-string', [at])) : s.slice(0, 10);
  return journalDay(day) ? day : null;
}
/* By priority, none counting as B, then the earlier of its dates, then title. */
function inOrder(tasks: BrainTask[]) {
  const key = (t: BrainTask) => [prop(t, 'priority') || 'B', [prop(t, 'due'), prop(t, 'scheduled')].filter(Boolean).sort()[0] ?? '9999', t.title.toLowerCase()];
  return tasks.map(t => ({ t, k: key(t) })).sort((a, b) => { const i = a.k.findIndex((x, i) => x !== b.k[i]); return i < 0 ? 0 : a.k[i] < b.k[i] ? -1 : 1; }).map(x => x.t);
}
/* Where the week of DAYS days from FROM shows TASKS. A date that was missed is overdue, but a planned day only
   where no due date says more; what has no date in these days is there when it is next. */
function weekRows(tasks: BrainTask[], from: string, days: number): AgendaRow[] {
  const end = new Date(Date.parse(from) + days * 864e5).toISOString().slice(0, 10), rows: AgendaRow[] = [];
  for (const task of inOrder(tasks)) {
    const due = dayOf(task.view.due), before = rows.length;
    for (const [why, day] of [['due', due], ['scheduled', dayOf(task.view.scheduled)]] as const)
      if (day && day < end && !(why === 'scheduled' && day < from && due)) rows.push({ task, section: day < from ? 'overdue' : 'dated', why, day });
    if (rows.length === before && stateOf(task) === 'next') rows.push({ task, section: 'next', why: null, day: null });
  }
  return rows;
}
const openTasks = async (o?: AskOptions) => {
  const { rows, more } = await find({ tag: ISSUE, open: '1', fields: TASK_FIELDS }, MOST, o);
  return { tasks: rows.map(r => taskOf(r)), more };
};
async function lastChange(since: string | number, limit = 1) {
  const v = answered(await ask('GET', query('/v1/changes', { since, limit })));
  if (!isObj(v) || typeof v.upto !== 'number' || !Array.isArray(v.changes)) return signal('user-error', 'second-brain did not say what changed');
  return { upto: v.upto, more: v.more === true, rows: v.changes.map(rowOf) };
}
/* UPTO, the last change before the read, is asked for when it is not given. */
async function readAgenda(view: AgendaView, upto?: number): Promise<AgendaRows> {
  const fromFields = L.call('decode-wall-time', [L.call('current-time'), intern('local')]), from = L.S.str(L.call('notes--day-string', [fromFields]));
  upto ??= (await lastChange('now')).upto;
  const { tasks, more } = await openTasks();
  const rows = view === 'week' ? weekRows(tasks, from, DAYS) : inOrder(tasks).map(task => ({ task, section: 'list', why: null, day: null }));
  return { rows: rows.slice(0, MOST), more: more || rows.length > MOST, from, fromFields, upto };
}
/* The faces of an agenda buffer, which Scheme names without their ba- prefix. */
const AF = ['', 'ba-title', 'ba-head', 'ba-today', 'ba-ref', 'ba-label', 'ba-over', 'ba-time', 'ba-state', 'ba-pri', 'ba-tags', 'ba-dim'];
const faceOf = new Map(AF.map((n, i) => [intern(n.slice(3)) as SchemeValue, i]));
/* A line Scheme laid out, #(TEXT SPANS) with SPANS a list of START END FACE; anything else is refused. */
function checked(l: SchemeValue, who: string): AgendaLine {
  const bad = (): never => signal('wrong-type-argument', `${who} gave lines that are not an agenda`);
  const [text, spans] = Array.isArray(l) && l.length === 2 ? l : [];
  if (typeof text !== 'string' || text.length > 4 * TEXT || text.includes('\n') || !L.isList(spans)) return bad();
  const flat = L.arr(spans), out: [number, number, number][] = [];
  if (flat.length > 3 * 32) return bad();
  for (let k = 0; k < flat.length; k += 3) {
    const from = flat[k], to = flat[k + 1], f = faceOf.get(flat[k + 2]);
    if (!(Number.isInteger(from) && Number.isInteger(to) && 0 <= (from as number) && from! <= to! && (to as number) <= text.length && f)) return bad();
    out.push([from as number, to as number, f]);
  }
  return { text, spans: out };
}
/* The lines brain-agenda-task-line laid out, by what each shows, while it is the same procedure: an agenda read
   again lays out only the rows that changed. */
let kept = { by: undefined as SchemeValue, lines: new Map<string, AgendaLine>() };
/* Scheme's lines for READ: #(LINES TODAY), each line a heading or the index of the row it shows, and TODAY the
   line to start on or #f. Anything else is refused. */
function layout(view: AgendaView, read: AgendaRows) {
  const bad = (): never => signal('wrong-type-argument', 'brain-agenda-layout gave lines that are not an agenda');
  const rows = read.rows.map(r => [r.section === 'list' ? false : intern(r.section), r.why ?? false, r.day ?? false, taskData(r.task)] as SchemeValue[]);
  const out = L.call('brain-agenda-layout', [intern(view), view === 'week' ? read.fromFields : false, DAYS, rows, read.more]);
  const [ls, today] = Array.isArray(out) ? out : [];
  if (!Array.isArray(ls) || ls.length > 2 * read.rows.length + 64 || !(today === false || Number.isInteger(today) && (today as number) < ls.length)) return bad();
  const by = L.get('brain-agenda-task-line'), was = kept.by === by ? kept.lines : new Map<string, AgendaLine>(), now = new Map<string, AgendaLine>();
  const lines = ls.map((l): AgendaLine => {
    if (!Number.isInteger(l)) return checked(l, 'brain-agenda-layout');
    const r = read.rows[l as number] ?? bad(), t = r.task;
    const key = JSON.stringify([view, read.from, r.section, r.why, r.day, t.ref, t.title, t.view.state, t.view.priority, t.tags, t.view.trust, t.by, t.view.due, t.view.scheduled]);
    const line = now.get(key) ?? was.get(key) ?? checked(L.call('brain-agenda-task-line', [view === 'week' ? read.fromFields : false, ...rows[l as number]]), 'brain-agenda-task-line');
    now.set(key, line);
    return { ...line, row: r };
  });
  kept = { by, lines: now };
  return { lines, today: today === false ? -1 : today as number };
}
const placed = (r: AgendaRow) => `${r.task.id} ${r.section} ${r.why} ${r.day}`;
/* The line of LINES nearest WAS that shows ROW where it was, else the same task elsewhere, else WAS itself. */
function anchored(lines: AgendaLine[], was: number, row: AgendaRow | undefined) {
  const nearest = (test: (r: AgendaRow) => boolean) =>
    lines.reduce((best, l, i) => (l.row && test(l.row) && (best < 0 || Math.abs(i - was) < Math.abs(best - was)) ? i : best), -1);
  const at = row ? [nearest(r => placed(r) === placed(row)), nearest(r => r.task.id === row.task.id)].find(i => i >= 0) : undefined;
  return at ?? Math.min(was, lines.length - 1);
}
/* Ask second-brain and write VIEW into the agenda buffer. second-brain is asked first, so one that cannot answer leaves the
   buffer as it was. With KEEP point stays on its task where the new view has it, else on its line; without, it goes
   to today's line, or the first task. FOLLOWING: the agenda that is read again because second-brain changed, up to UPTO. */
async function fillAgenda(view: AgendaView, keep: boolean, following?: { buffer: EdBuffer; agenda: Agenda; upto?: number }, active?: () => boolean) {
  const mine = following ? fills : ++fills;
  if (!following) explicitFills++;
  let read: AgendaRows;
  try { read = await readAgenda(view, following?.upto); } finally { if (!following) explicitFills--; }
  if (active && !active() || keep && !Ed.getBuffer(AGENDA)) return null;
  if (following) {
    const { buffer, agenda } = following;
    if (agendaShown() !== buffer || buffer.agenda !== agenda || mine !== fills) return buffer;
    if (agenda.from === read.from && agenda.more === read.more && agenda.rows.length === read.rows.length &&
        read.rows.every((r, i) => placed(r) === placed(agenda.rows[i]) && r.task.base === agenda.rows[i].task.base)) {
      Object.assign(agenda, { upto: read.upto, failed: false });
      return buffer;
    }
  }
  const b = Ed.getBufferCreate(AGENDA), old = b.mode === 'second-brain-agenda-mode' ? b.agenda as Agenda | undefined : undefined;
  // An answer to an earlier question than the one the buffer shows is not written over it.
  if (old && mine < old.asked) return b;
  const { lines, today } = layout(view, read);
  const ws = Ed.windowList().filter(w => w.buffer === b && w !== E.sel);
  const was = (pt: number) => { const n = lineNoB(b, pt) - 1; return [n, old!.lines[n]?.row] as const; };
  const marks = keep && old ? [was(b.pt), ...ws.map(w => was(w.pt))] : null;
  if (b.mode !== 'second-brain-agenda-mode') Ed.switchMajorMode(b, 'second-brain-agenda-mode');
  b.readOnly = true; b.evilState = 'motion';
  b.text = lines.map(l => l.text).join('\n') + '\n';
  b.agenda = { view, lines, rows: read.rows, from: read.from, more: read.more, upto: read.upto, asked: mine, failed: false };
  b.modified = false; Ed.clearUndo(b);
  const first = today >= 0 ? today : Math.max(0, lines.findIndex(l => l.row));
  const at = (i: number) => (marks ? lineStartB(b, anchored(lines, ...marks[i]) + 1) : lineStartB(b, first + 1));
  /* Each window keeps a point of its own, on its own row: a task can be on two days. */
  b.pt = at(0);
  ws.forEach((w, i) => { w.pt = at(i + 1); });
  if (E.sel?.buffer === b) E.sel.pt = b.pt;
  /* The same text can have other faces: what a title said can now be a field. */
  b._balx = undefined;
  return b;
}
async function showAgenda(view: AgendaView | undefined) {
  const { w: sel, active } = brainTarget();
  // Read before anything is refused, or the key would go into the text.
  if (!view) view = await Ed.callWithEditorIO(intern('brain-agenda-read-view'), []) === intern('list') ? 'list' : 'week';
  if (!active()) return;
  const b = await fillAgenda(view, false, undefined, active);
  if (!b || !active()) return;
  const shown = sel.buffer === b ? sel : Ed.windowFor(b);
  if (shown) { Ed.selectWindow(shown); schedulePoll(); return; }
  const reuse = !!sel.parent && sel.popup && !sel.dedicated;
  const displacing = reuse || (!!sel.parent && Ed.windowList().some(w => w !== sel && !w.dedicated));
  const saved = (reuse ? agendaReturns.get(sel.displayBinding) : undefined) ??
    (displacing ? L.call('%window-configuration-save') : false);
  if (reuse) Ed.setWindowBuffer(b, sel);
  const w = reuse ? sel : Ed.popToBuffer(b, true);
  agendaReturns.set(w.displayBinding, saved);
  schedulePoll();
}
/* The agenda that is shown, read again after an add or a change: #f, or why it still shows what it did; only #t
   for a copy from a journal. A change made from its old lines is one against what they showed. */
async function refreshAgenda(privateCopy = false): Promise<SchemeValue> {
  const b = agendaShown();
  if (!b) return false;
  try { await fillAgenda((b.agenda as Agenda).view, true); Ed.scheduleRender(); return false; }
  catch (e) { return privateCopy || Ed.errorText(e); }
}
/* The agenda a window shows follows second-brain: every few seconds it asks what changed, reads the tasks again when one of
   them did or the day is another, and leaves the window and the minibuffer alone. */
const POLL_MS = 5000;
let pollTimer: ReturnType<typeof setTimeout> | undefined, polling = false;
const agendaShown = () => { const b = Ed.getBuffer(AGENDA); return b && b.mode === 'second-brain-agenda-mode' && b.agenda && Ed.windowFor(b) ? b : null; };
function schedulePoll() {
  if (!agendaShown()) { clearTimeout(pollTimer); pollTimer = undefined; return; }
  if (!polling && pollTimer === undefined) pollTimer = setTimeout(() => { pollTimer = undefined; void poll(); }, POLL_MS);
}
async function poll() {
  const buffer = agendaShown(), agenda = buffer?.agenda as Agenda | undefined;
  if (!buffer || !agenda) return;
  if (explicitFills) { schedulePoll(); return; }
  polling = true;
  try {
    const { upto, more, rows } = await lastChange(agenda.upto, 200), shown = new Set(agenda.rows.map(r => r.task.id));
    if (agendaShown() !== buffer || buffer.agenda !== agenda) return;
    if (more || L.S.str(L.call('journal-day-string')) !== agenda.from || rows.some(r => r.tags.includes(ISSUE) || shown.has(r.id))) {
      await fillAgenda(agenda.view, true, { buffer, agenda, upto: more ? undefined : upto });
      if (buffer.agenda !== agenda) Ed.scheduleRender();
    } else Object.assign(agenda, { upto, failed: false });
  } catch (e) {
    if (agendaShown() !== buffer || buffer.agenda !== agenda) return;
    if (!agenda.failed) Ed.message(`The agenda could not follow second-brain (r asks again): ${Ed.errorText(e)}`);
    agenda.failed = true;
  } finally { polling = false; schedulePoll(); }
}
{
  const prev = H.postCommand;
  H.postCommand = (def, b, failed) => { if (prev) prev(def, b, failed); schedulePoll(); };
}
const prevLexSeg = H.lexSeg;
H.lexSeg = (b, from, to, seg, budget) => {
  if (b.mode !== 'second-brain-agenda-mode' || !b.agenda) return prevLexSeg ? prevLexSeg(b, from, to, seg, budget) : null;
  const c = b._balx as AgendaLex | undefined;
  if (c && c.ver === b.ver && c.from === from && c.to === to) return c;
  const lines = (b.agenda as Agenda).lines, text = seg as string, cls = new Uint8Array(text.length);
  /* The segment starts at FROM, which need not start a line: OFF is where its first line starts, from FROM. */
  let n = lineNoB(b, from) - 1, off = lineStartB(b, n + 1) - from;
  for (; off < text.length && n < lines.length; n++) {
    for (const [s, e, face] of lines[n].spans) cls.fill(face, Math.max(0, off + s), Math.max(0, Math.min(text.length, off + e)));
    off += lines[n].text.length + 1;
  }
  return b._balx = { ver: b.ver, from, to, cls, names: AF };
};
Ed.host.page.addStyle('brain-css', `
.text .ba-title { font-weight: 700; color: var(--fn); }
.text .ba-head { font-weight: 700; color: var(--fg); }
.text .ba-today { font-weight: 700; color: var(--kw); }
.text .ba-ref { color: var(--dim); }
.text .ba-dim { color: var(--dim); }
.text .ba-label { color: var(--co); }
.text .ba-time { color: var(--co); }
.text .ba-over { color: var(--rb1); font-weight: 600; }
.text .ba-state { color: var(--rb1); font-weight: 700; }
.text .ba-pri { color: var(--kw); font-weight: 600; }
.text .ba-tags { color: var(--dim); background: rgb(127 127 127 / 0.12); border-radius: 3px; }
`);

const agendaOf = (b: EdBuffer) => { if (b.mode !== 'second-brain-agenda-mode' || !b.agenda) signal('user-error', 'Not in the agenda'); return b.agenda as Agenda; };
/* A row the agenda showed, for Scheme to hand back: the task as that line showed it. */
class TaskRow implements SchemeForeign {
  readonly task: BrainTask;
  constructor(task: BrainTask) { this.task = task; }
  __print() { return '#<brain-task-row>'; }
}
/* The row X names: a TaskRow, the line of the agenda that shows the task whose id is X, or the line at point. */
function rowFor(x: SchemeValue): TaskRow {
  if (x instanceof TaskRow) return x;
  if (typeof x === 'string' && x) {
    const row = agendaData()?.rows.find(r => r.task.id === x);
    return row ? new TaskRow(row.task) : signal('user-error', 'The agenda does not show that task any more');
  }
  const b = cur(), l = agendaOf(b).lines[lineNoB(b, b.pt) - 1];
  return l?.row ? new TaskRow(l.row.task) : signal('user-error', 'No task on this line');
}
const taskIn = (x: SchemeValue) => (x instanceof TaskRow ? x.task : signal('wrong-type-argument', 'Expected a second-brain task row', x));
L.D('%brain-agenda-row', '&optional TASK', 'The row of the agenda that shows TASK, a task id, or the one at point (internal).', ([x]: SchemeValue[]) =>
  rowFor(L.absent(x) ? false : x) as unknown as SchemeValue);
L.D('%brain-task-row-data', 'ROW', 'The task ROW showed, as the agenda layout has it (internal).', ([x]: SchemeValue[]) => taskData(taskIn(x)));
/* The fields of a change as Scheme gives them, an alist: a text for each field, #f to clear one that can be
   cleared, a list of tags for add_tags and remove_tags. With ADD, those of a new task: texts, its title not
   empty, and a list of tags for tags. */
const CLEARED = ['priority', 'due', 'scheduled', 'waiting_on', 'text'];
function changeFields(x: SchemeValue, add = false): BrainFields {
  const out: BrainFields = {}, bad = (): never => signal('wrong-type-argument', `Expected the fields of a ${add ? 'new task' : 'task change'}`, x);
  const word = (t: SchemeValue) => (typeof t === 'string' && t.length && t.length <= 64 && !/[\s,]/.test(t) ? t : bad());
  for (const p of L.arr(x)) {
    if (!(p instanceof L.Pair) || typeof p.car !== 'string' || Object.hasOwn(out, p.car)) return bad();
    const k = p.car, v = p.cdr;
    if (add ? k === 'tags' : k === 'add_tags' || k === 'remove_tags') { const tags = L.isList(v) ? L.arr(v) : bad(); out[k] = tags.length <= 64 ? tags.map(word) : bad(); }
    else if (k === 'title' || k === 'state' || CLEARED.includes(k)) out[k] = typeof v === 'string' && v.length <= (k === 'text' ? DRAFT / 2 : TEXT) ? v : v === false && !add && CLEARED.includes(k) ? null : bad();
    else return bad();
  }
  return Object.keys(out).length && (!add || out.title) ? out : bad();
}
/* The document of a new task with FIELDS, made from the journal entry J if there is one, and the way to send it. */
async function newTask(fields: BrainFields, j: BrainJournalDraft | undefined): Promise<{ body: BrainFields; via?: BrainVia }> {
  const body = inStep({}, { state: 'todo', ...fields, tags: [...new Set([ISSUE, ...words(fields.tags)])] });
  return j ? fromJournal(j, body) : { body };
}
/* Change the task ROW showed and read the agenda again: #(TASK ALSO REFRESH-ERROR), ALSO what else changed there.
   A change second-brain does not take fails, and the agenda then shows what second-brain has. */
Ed.blockingEditorPrimitive('%brain-task-change', 'ROW FIELDS', 'Change the task ROW showed with FIELDS, an alist (internal).', async ([x, f]) => {
  const task = taskIn(x), fields = changeFields(f);
  let r: Awaited<ReturnType<typeof change>>;
  try { r = await change(task, fields); } catch (e) { await refreshAgenda(); throw e; }
  H.brainChanged?.();
  return [taskData(r.task), r.also, await refreshAgenda()];
});
Ed.blockingEditorPrimitive('%brain-agenda-show', 'VIEW', 'Show the agenda of the week (week) or every open task (list), or with #f the one brain-agenda-read-view reads (internal).',
  async ([v]) => { await showAgenda(v === false ? undefined : v === intern('list') ? 'list' : 'week'); return false; });
Ed.blockingEditorPrimitive('%brain-agenda-redo', '', 'Ask second-brain again for what the agenda shows (internal).',
  async () => { await fillAgenda(agendaOf(cur()).view, true); return false; });
L.D('%brain-agenda-return', '', 'Restore the view the agenda displaced in this window and answer #t; #f when it displaced none (internal).', () => {
  agendaOf(cur());
  const key = E.sel!.displayBinding, saved = agendaReturns.get(key);
  if (!saved) return false;
  L.call('%window-configuration-restore!', [saved]);
  agendaReturns.delete(key);
  return true;
});
Ed.blockingEditorPrimitive('%brain-agenda-open', 'ROW', 'Open the document of the task ROW showed; the agenda still returns where it did (internal).', async ([x]) => {
  const { id } = taskIn(x), { w, active } = brainTarget(), saved = agendaReturns.get(w.displayBinding);
  const shown = await open(id, active);
  if (shown && w.buffer === shown && saved !== undefined) agendaReturns.set(w.displayBinding, saved);
  return false;
});
/* What a new task is about, from where it is asked for: the Visual selection of B, then a link to the note at
   point when it has an ID. Use the reference for the label too: the task may be more visible than the note. */
function about(b: EdBuffer) {
  const ref = noteRefAt(b);
  const sel = EC.stateOf(b) === 'visual' && b.mark !== null ? (([s, e]) => b.rope.slice(s, e).trim())(EC.visualRange(b, true)) : '';
  return [sel, ref ? brainLink(ref, ref) : ''].filter(x => x).join('\n\n');
}
L.D('%brain-task-about', '', 'What a task asked for here is about: the Visual selection, then a link to the identified note at point. Refuses without second-brain (internal).', () => {
  requireBrain();
  return about(cur());
});
/* Add a task, and say so as brain-task-added has it said. A command that cannot wait, as one of a user's own may
   be, gets the add as its result for the command loop to wait for. */
async function addTask([f]: SchemeValue[]): Promise<SchemeValue> {
  const j = Notes.journalSource(cur()), { body, via } = await newTask(changeFields(f, true), j), d = await create(body, via);
  H.brainChanged?.();
  const says = L.call('brain-task-added', [j ? j.date : taskData(taskMade(d)), await refreshAgenda(!!j)]);
  Ed.message(typeof says === 'string' && says.length <= TEXT * 4 ? says : 'Task added');
  return false;
}
const addProc = L.D<SchemeProcedure>('%brain-task-add', 'FIELDS', 'Add a task with FIELDS, an alist; from a journal entry, with the tags that hide it (internal).', addTask);
addProc.gen = function* (args) {
  if (!L.S.canSuspendHere()) return addTask(args) as unknown as SchemeValue; // tail result awaited by the command loop
  return (yield new L.S.Block(addTask(args), 'the second-brain task')) as SchemeValue;
};

/* ---------- the task draft ---------- */
/* A task is written, or one second-brain has changed, in *Task*, in markdown-mode with second-brain-capture-mode on; Scheme lays
   it out and reads it. The host keeps the tab that owns it, the windows to return to (WIN), the document it is (D)
   and, for one second-brain has, the TASK. DATA is Scheme's own; SENDING: second-brain is being asked to take it; DONE: it is
   saved, and the return to the windows is still to come. */
const CAPTURE = '*Task*';
interface Capture {
  win: SchemeValue; owner: WeakRef<EdTab>; initial: number; sending: boolean; discarding?: boolean; data: SchemeValue;
  d: BrainDraft; task?: BrainTask; done?: { outcome: SchemeValue[]; current(): boolean }; journal?: BrainJournalDraft;
}
const captureOwners = new WeakMap<EdBuffer, Capture>();
let captureBuffer: WeakRef<EdBuffer> | undefined;
Ed.defineMinorMode({ name: 'second-brain-capture-mode', lighter: ' Capture', pretty: 'Task capture', doc: 'The keys of a buffer a task is written in (second-brain-task-capture, second-brain-task-edit): C-c C-c adds the task to second-brain, or saves what was changed of one it has, and C-c C-k drops it; C-c C-t sets its state, C-c , its priority, C-c C-s and C-c C-d when it is scheduled and due, C-c C-q its tags. The state is second-brain-capture-enabled.' });
function capturing(required: true): EdBuffer;
function capturing(required: false): EdBuffer | undefined;
function capturing(required = true): EdBuffer | undefined {
  const b = captureBuffer?.deref(), owner = b && captureOwners.get(b);
  if (b && owner && owner === b.capture && Ed.bufferLive(b)) return b;
  if (required) signal('user-error', 'No task is being written (SPC o writes one)');
}
/* A draft whose tab was closed, with its frame or alone, passes to the tab that asks for it, with its windows. */
function requireOwner(c: Capture) {
  const tab = (E.frame ?? E.implicit).tab, owner = c.owner.deref();
  if (!owner || ![E.implicit, ...E.frames].some(f => f.tabs.includes(owner))) { c.owner = new WeakRef(tab); c.win = L.call('%window-configuration-save'); }
  if (tab !== c.owner.deref()) signal('user-error', 'The task belongs to another frame or tab');
  if (c.sending) signal('user-error', c.task ? 'The task is being saved' : 'The task is being added');
  if (c.discarding) signal('user-error', 'Waiting for an answer about dropping the task draft');
}
function captureRevision(b: EdBuffer, c: Capture) {
  const { ver, dirtyGeneration, readOnly, name, mode, restriction } = b;
  return () => Ed.bufferLive(b) && captureOwners.get(b) === c && b.capture === c &&
    (E.frame ?? E.implicit).tab === c.owner.deref() && b.file === null && !b.shared && !b.saveLocalBuffer &&
    !b.brainNote && b.name === name && b.mode === mode && b.restriction === restriction &&
    b.ver === ver && b.dirtyGeneration === dirtyGeneration && b.readOnly === readOnly;
}
/* Restore only after this revision is safe to retire. Restoring windows and
   the kill hooks can run Scheme, so neither step can adopt the draft and lose its edits. */
function leaveCapture(b: EdBuffer, c: Capture, current: () => boolean) {
  const changed = () => signal('user-error', 'The task draft changed; it was kept');
  if (!current()) return changed();
  L.call('%window-configuration-restore!', [c.win]);
  Ed.retireOwnedBuffer(b, current);
  if (Ed.bufferLive(b)) return changed();
  captureOwners.delete(b);
  b.capture = undefined;
}
/* The draft, owned here and selected, with what it was opened as. */
function ownDraft() {
  const b = capturing(true), c = captureOwners.get(b)!;
  requireOwner(c);
  const { w, active } = brainTarget();
  if (!active() || w.buffer !== b || cur() !== b) signal('user-error', 'Select the task draft to finish it');
  return { b, c, w, active, current: captureRevision(b, c) };
}
const DRAFT = TEXT * 256, HEAD = '---\ntitle: ';
Ed.blockingEditorPrimitive('%brain-task-fields', 'ROW', 'The task ROW showed, as second-brain has it now: #(FIELDS TEXT ROW), FIELDS an alist of its fields\' texts and ROW the task to change (internal).', async ([x]) => {
  const n = await node(taskIn(x).id), t = taskOf(n), body = text(n.body.text).trimEnd().replace(/^(?:[ \t]*\n)+/, ''); // as brain-task--body reads it
  if (n.gone || !n.tags.includes(ISSUE)) return signal('user-error', `${t.ref} is no task any more`);
  const fields: [string, string][] = [['title', oneLine(t.title)], ['tags', t.tags.join(' ')],
    ...['state', 'priority', 'scheduled', 'due', 'waiting_on'].map((k): [string, string] => [k, prop(t, k)])];
  if (body.length > DRAFT / 2 || fields.some(([, v]) => v.length > TEXT)) return signal('user-error', `${t.ref} is too long to change here`);
  return [L.listOf(fields.map(([k, v]) => new L.Pair(k, v))), body, new TaskRow(t) as unknown as SchemeValue];
});
L.D('%brain-task-draft', 'TEXT POINT ROW DATA', 'Show *Task* in a window below with TEXT, front matter between lines of ---, and point at POINT: a new task, in Insert state, or with ROW a change to that task. DATA is kept for %brain-task-draft-state (internal).', ([contents, at, x, data]: SchemeValue[]) => {
  const t = x === false ? undefined : taskIn(x), from = E.frame ?? E.implicit;
  if (capturing(false)) signal('user-error', 'A task is being written already');
  if (typeof contents === 'string' && contents.length > DRAFT) signal('user-error', 'That is too long for a task');
  const s = typeof contents === 'string' && /^---\n[^]*\n---(\n|$)/.test(contents) ? contents : `${HEAD}\nstate: todo\n---\n\n`;
  const b = Ed.newFileBuffer(CAPTURE), journal = t ? undefined : Notes.journalSource(cur());
  const c: Capture = { win: L.call('%window-configuration-save'), owner: new WeakRef(from.tab), initial: b.ver, sending: false, data,
    d: t ? { id: t.id, base: t.base, view: t.view, lost: [] } : fresh(), task: t, journal };
  b.rope.reset(s);
  b.capture = c; captureOwners.set(b, c); captureBuffer = new WeakRef(b);
  if (journal) Ed.isolateYanks(b);
  Ed.registerBuffer(b);
  Ed.switchMajorMode(b, 'markdown-mode');
  Ed.makeLocal(b, 'second-brain-capture-enabled'); b.locals!.set('second-brain-capture-enabled', true);
  Ed.popToBuffer(b, true);
  b.pt = typeof at === 'number' && Number.isInteger(at) && at >= 1 && at <= s.length + 1 ? at - 1 : Math.min(HEAD.length, s.length);
  if (E.evil && !t && EC.stateOf(b) !== 'insert') EC.enterInsert(b, 1, false);
  if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
  return false;
});
L.D('%brain-task-draft-state', '', 'The task draft, or #f: #(BUFFER REF PRIVACY DATA DONE CURRENT LOST). REF names the task being changed, #f for a new one; PRIVACY what a copy from a journal inherits, or #f; DONE the outcome of its save when the return to the windows is still to come, CURRENT whether the draft is as it was saved; LOST whether second-brain may have a save whose answer was lost (internal).', () => {
  const b = capturing(false), c = b && captureOwners.get(b);
  return b && c ? [b, c.task?.ref ?? false, c.journal ? inheritedPrivacy(c.journal) : false, c.data, c.done?.outcome ?? false, !!c.done?.current(), c.d.lost.length > 0] : false;
});
L.D('%brain-task-draft-resume', '', 'Select the task draft owned here and answer #t; #f when there is none (internal).', () => {
  const b = capturing(false);
  if (!b) return false;
  requireOwner(captureOwners.get(b)!);
  const w = Ed.windowFor(b);
  if (w) Ed.selectWindow(w); else Ed.popToBuffer(b, true);
  return true;
});
L.D('%brain-task-draft-leave', '', 'Leave the selected task draft for the windows it was written from, when it is as it was opened; #t when it was left (internal).', () => {
  const { b, c, current } = ownDraft();
  if (b.ver !== c.initial || b.modified) return false;
  leaveCapture(b, c, current);
  return true;
});
Ed.blockingEditorPrimitive('%brain-task-draft-save', 'FIELDS', 'Save the selected task draft with FIELDS, an alist: add it, or change its task, then return to the windows it was written from and read the agenda again. Once saved, FIELDS is ignored and only the return is tried again. #(KIND TASK REPORT STAY REFRESH), as brain-task-draft-outcome takes it (internal).', async ([f]) => {
  const { b, c, active, current } = ownDraft(), j = c.journal, d = c.d, was = { ...d };
  if (c.done) return c.done.current() ? leave(b, c, c.done.current) : [...c.done.outcome, true, false];
  if (!current()) return signal('user-error', 'The task draft no longer belongs to second-brain');
  const fields = changeFields(f, !c.task);
  let r: BrainPut;
  c.sending = b.saving = true;
  try {
    const { body, via } = c.task ? { body: changed({ ...c.task, view: d.view }, fields).view, via: undefined } : await newTask(fields, j);
    r = await put(d, body, via);
  } finally { c.sending = b.saving = false; }
  if (r.kind === 'saved' || r.kind === 'unknown') H.brainChanged?.();
  const now = r.kind === 'conflict' && taskData(taskMade(d));
  // What the report has no room for is shown beside the draft.
  if (r.kind === 'conflict' && Object.entries(d.view).some(([k, v]) => !same(k, was.view[k], v) && (k === 'text' || brief(v).endsWith('…')))) {
    if (active()) showConflict(b, render(d.view).text); else Object.assign(d, was);
  }
  if ('report' in r) return [intern(r.kind), r.report, now, false, false];
  c.done = { outcome: [intern('saved'), j ? j.date : taskData(taskMade(d, c.task?.by)), r.also], current };
  if (active() && cur() === b) return leave(b, c, current);
  return [...c.done.outcome, '', false];
});
/* Return from the saved draft to its windows, and read the agenda again. */
async function leave(b: EdBuffer, c: Capture, current: () => boolean): Promise<SchemeValue[]> {
  try { leaveCapture(b, c, current); }
  catch (e) { return [...c.done!.outcome, c.journal ? '' : Ed.errorText(e), false]; }
  return [...c.done!.outcome, false, await refreshAgenda(!!c.journal)];
}
Ed.blockingEditorPrimitive('%brain-task-draft-discard', 'QUESTION', 'Ask QUESTION with fresh input, and on yes drop the task draft and return to the windows it was written from; #t when it was dropped (internal).', async ([q]) => {
  const b = capturing(true), c = captureOwners.get(b)!;
  requireOwner(c);
  const { w, active } = brainTarget(), current = captureRevision(b, c);
  const check = () => { if (!active() || w.buffer !== b || !current()) signal('user-error', 'The task draft or its window changed; draft kept'); };
  check();
  c.discarding = true;
  try {
    if (!await Ed.yesOrNo(typeof q === 'string' && q.trim() && q.length <= TEXT ? q : 'Discard this task draft?', check, true)) return false;
    check();
    leaveCapture(b, c, current);
  } finally { c.discarding = false; }
  return true;
});

globalThis.EdBrainPicker = {
  async search(q = '') {
    if (!hasBrain()) return [];
    return (await titles(q, 200).catch(() => [])).map(r => {
      const task = r.tags.includes(ISSUE);
      return { id: r.id, kind: task ? 'task' : 'note', title: oneLine(r.title) || r.id,
        annotation: [r.place === 'document' ? '' : r.place, tagText(r.tags.filter(t => t !== ISSUE))].filter(Boolean).join(' · ') };
    });
  },
  async preview(id) { return draftOf(id)?.text ?? recordText(await node(id)); },
  open,
  async prepareOpen(id, active) {
    const n = await node(id), display = active() && await prepareNode(n);
    return active() && display;
  },
  async startAgenda() {
    if (!useProgram()) return null;
    const from = L.S.str(L.call('journal-day-string'));
    // The start asks the program alone, and says nothing of what goes wrong.
    const read = await openTasks({ maxMs: 1000, via: 'program' }).catch(() => null);
    if (!read) return null;
    const today: BrainStartTask[] = [], next: BrainStartTask[] = [], seen = new Set<string>();
    for (const { task, section } of weekRows(read.tasks, from, 1)) {
      if (section === 'overdue' || seen.has(task.id)) continue;
      seen.add(task.id);
      (section === 'next' ? next : today).push({ id: task.id, title: oneLine(task.title) || task.ref });
    }
    return { today, next };
  },
};
globalThis.Brain = {
  open, noteTitled, saveNote,
  status: {
    enabled: hasBrain,
    identity: async onCancel => (await identity({ onCancel })).name,
    openTasks: async onCancel => (await openTasks({ onCancel })).tasks,
    doneTasks: async (limit, onCancel) => (await find({ tag: ISSUE, where: '{"state":"done"}', has: 'resolved', fields: TASK_FIELDS }, limit, { onCancel })).rows.map(r => taskOf(r)),
    notes: async (limit, onCancel) => (await find({ tag: `-${ISSUE}` }, limit, { onCancel })).rows,
    upTo: (tasks, day) => [...new Set(weekRows(tasks, day, 1).filter(r => r.section !== 'next').map(r => r.task))],
    inOrder, node, changed, change,
    fields: x => changeFields(x), TEXT, stateOf,
    showLinks(name, title, links) {
      const b = Ed.getBufferCreate(name);
      show(b, [`# ${oneLine(title)}`, '', ...linkLines(links)].join('\n') + '\n');
      b.pt = 0;
      return b;
    },
    oneLine,
  },
};
})();
