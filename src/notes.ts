/* Local Markdown notes, daily templates and calendar input shared by Brain commands. */
interface NotesDate { date: Date; time: string | null }
type NotesLocation = { buffer: EdBuffer; pos: number } | { path: string; line: number };
interface NoteTemplate { key: string; desc: string; file: string; body: string; tags: string[] }
interface NotesApi {
  now(): Date;
  strftime(format: string, date: Date): string;
  parseDate(input: string, base?: Date): NotesDate | null;
  readDate(prompt: string, def?: string): Promise<NotesDate>;
  keyOf(prompt: string, keys: string[]): Promise<string>;
  addDays(date: Date, days: number): Date;
  createNote(title: string): Promise<{ id: string; file: string; cursor: number }>;
  visitNote(file: string, display?: boolean): EdBuffer | null | Promise<EdBuffer | null | false>;
  findId(id: string, local?: boolean): Promise<NotesLocation | null>;
  idAtPoint(buffer: EdBuffer): string | null;
  gotoId(buffer: EdBuffer, id: string | null): void;
}

(function () {
'use strict';
const { L, Ed } = globalThis, { CMD, D, signal, intern, arr, listOf } = L;
const { bol, eol } = Ed;
const boardRequest = async ([name, json]: SchemeValue[]) => {
  const command = L.S.str(name);
  if (!command.startsWith('notes-')) return signal('user-error', 'Expected a notes board command');
  let args: unknown = [];
  if (json !== undefined && json !== false) {
    try { args = JSON.parse(L.S.str(json)); }
    catch { return signal('user-error', 'Board arguments must be a JSON array'); }
  }
  if (!Array.isArray(args)) return signal('user-error', 'Board arguments must be a JSON array');
  const result = await Ed.sync.call({ cmd: command, args });
  if (result.error) return signal(result.error.condition, result.error.report);
  return Ed.sync.fromJSON(result.value);
};
const boardProcedure = D('notes-board-request', 'COMMAND [JSON-ARGUMENTS]', 'Call a board endpoint using its JSON arguments and return the result as Scheme data.', boardRequest) as SchemeProcedure;
boardProcedure.gen = function* (args): SchemeGen {
  return (yield new L.S.Block(boardRequest(args), 'the board request')) as SchemeValue;
};
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const p2 = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${String(d.getFullYear()).padStart(4, '0')}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const hm = (d: Date) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
const localDate = (y: number, m: number, day: number) => { const d = new Date(0); d.setHours(0, 0, 0, 0); d.setFullYear(y, m, day); return d; };
const addDays = (d: Date, n: number) => localDate(d.getFullYear(), d.getMonth(), d.getDate() + n);
const exactDate = (y: number, m: number, day: number) => { const d = localDate(y, m, day); return d.getMonth() === m && d.getDate() === day ? d : null; };

function strftime(f: string, d: Date) {
  return f.replace(/%([YmdHMSFTzaAbBeIpjuwy%])/g, (_, c) => {
    switch (c) {
      case 'Y': return String(d.getFullYear()); case 'm': return p2(d.getMonth() + 1); case 'd': return p2(d.getDate());
      case 'H': return p2(d.getHours()); case 'M': return p2(d.getMinutes()); case 'S': return p2(d.getSeconds());
      case 'F': return ymd(d); case 'T': return `${hm(d)}:${p2(d.getSeconds())}`;
      case 'z': { const o = -d.getTimezoneOffset(), a = Math.abs(o); return (o < 0 ? '-' : '+') + p2(Math.floor(a / 60)) + p2(a % 60); }
      case 'a': return DAY[d.getDay()]; case 'A': return DAY_LONG[d.getDay()];
      case 'b': return MONTH[d.getMonth()].slice(0, 3); case 'B': return MONTH[d.getMonth()];
      case 'e': return String(d.getDate()).padStart(2, ' '); case 'y': return p2(d.getFullYear() % 100);
      case 'j': return String(Math.round((+addDays(d, 0) - +localDate(d.getFullYear(), 0, 1)) / 86400000) + 1).padStart(3, '0');
      case 'u': return String(d.getDay() || 7); case 'w': return String(d.getDay());
      case 'I': return p2(d.getHours() % 12 || 12); case 'p': return d.getHours() < 12 ? 'AM' : 'PM';
      default: return '%';
    }
  });
}

/* Dates may be absolute, a weekday, named offsets, or signed calendar intervals, optionally with a time. */
function parseDate(input: string, base = Notes.now()): NotesDate | null {
  let s = input.trim().toLowerCase(), time: string | null = null;
  const tm = /(?:^|\s|(?<=\d)t)(\d{1,2}):(\d{2})$/.exec(s);
  if (tm) {
    const hour = +tm[1];
    /* A calendar shorthand can name the hour after midnight; an ISO time cannot. */
    if (hour > 24 || (hour === 24 && s[tm.index] === 't') || +tm[2] > 59) return null;
    time = `${p2(hour % 24)}:${tm[2]}`; s = s.slice(0, tm.index).trim();
  }
  const y = base.getFullYear(), month = base.getMonth(), day = base.getDate();
  let d: Date | null = localDate(y, month, day), m: RegExpExecArray | null;
  if (s === '' || s === 'today' || s === '.') { /* today */ }
  else if (s === 'tomorrow' || s === 'tom') d = addDays(d, 1);
  else if (s === 'yesterday') d = addDays(d, -1);
  else if ((m = /^([+-])(\d+)([dwmy])?$/.exec(s))) {
    const n = Number(m[1] + m[2]);
    if (m[3] === 'm') d = localDate(y, month + n, day);
    else if (m[3] === 'y') d = localDate(y + n, month, day);
    else d = addDays(d, m[3] === 'w' ? 7 * n : n);
  } else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) d = exactDate(+m[1], +m[2] - 1, +m[3]);
  else if ((m = /^(\d{1,2})[-/](\d{1,2})$/.exec(s))) {
    const nextYear = +m[1] - 1 < month || (+m[1] - 1 === month && +m[2] < day);
    d = exactDate(y + Number(nextYear), +m[1] - 1, +m[2]);
  } else if ((m = /^(\d{1,2})$/.exec(s))) {
    const next = +m[1] < day, candidate = addDays(localDate(y, month + Number(next), 1), +m[1] - 1);
    d = candidate.getDate() === +m[1] ? candidate : null;
  } else {
    const want = DAY.findIndex((name, i) => s === name.toLowerCase() || s === DAY_LONG[i].toLowerCase());
    if (want < 0) return null;
    d = addDays(d, (want - d.getDay() + 7) % 7 || 7);
  }
  if (!d || !Number.isFinite(+d)) return null;
  if (tm) d.setHours(+tm[1], +tm[2]);
  return { date: d, time };
}

const dateHistory: string[] = [];
async function readDate(prompt: string, def?: string) {
  const s = await Ed.readMini(prompt, '', null, { kind: 'notes-date', history: dateHistory });
  return parseDate(s === '' && def !== undefined ? def : s) ?? signal('user-error', `Not a date: ${s}`);
}
async function keyOf(prompt: string, keys: string[]) {
  const c = await Ed.readChar(prompt), k = L.chr(c) ?? String(c);
  return keys.includes(k) ? k : signal('user-error', `Invalid key ${k}`);
}
D('notes-read-date', '&optional PROMPT DEFAULT', 'Read a calendar date (today when empty); return it as YYYY-MM-DD.',
  async ([p, d]: SchemeValue[]) => ymd((await readDate(L.absent(p) ? 'Date: ' : L.S.str(p), L.absent(d) ? undefined : L.S.str(d))).date));
D('notes-parse-date', 'STRING', 'Return the calendar date named by STRING as YYYY-MM-DD, or #f.', ([s]: SchemeValue[]) => {
  const v = parseDate(L.S.str(s)); return v ? ymd(v.date) : false;
});
CMD('notes-insert-date', '', '', 'Insert a date, including a time if entered, in ISO format.', async () => {
  const d = await readDate('Date (default today): ');
  Ed.insertText(Ed.E.current, ymd(d.date) + (d.time ? `T${d.time}` : ''));
  return false;
});

const markdownFile = (path: string) => /\.(?:md|markdown)$/i.test(path);
const attached = () => Ed.sync?.started;
const visitNote = (file: string, display = true) => Ed.visit(attached() ? Ed.servedName(file) : file, display);

/* Metadata lives in a closed front matter block, not in an arbitrary line named id. */
const META_DELIM = /^---[ \t]*\r?$/;
const ID_FIELD = /^id:[ \t]*(.*)$/i, NOTE_ID = /^[\w-]+$/;
function noteIdScalar(s: string) {
  const scalar = s.trim();
  let value: unknown = scalar;
  if (scalar.startsWith('"')) {
    try { value = JSON.parse(scalar); } catch { return null; }
  } else if (scalar.startsWith("'") && scalar.endsWith("'")) value = scalar.slice(1, -1);
  return typeof value === 'string' && NOTE_ID.test(value) ? value : null;
}
function frontMatter(rope: Rope) {
  const start = eol(rope, 0);
  if (!META_DELIM.test(rope.slice(0, start))) return null;
  let id: string | null = null, field: { from: number; to: number } | undefined;
  for (let from = start + 1; from < rope.length;) {
    const to = eol(rope, from), line = rope.slice(from, to);
    if (META_DELIM.test(line)) return { id, field, insert: start + 1, end: to, newline: rope.charAt(start - 1) === '\r' ? '\r\n' : '\n' };
    const m = ID_FIELD.exec(line.trimEnd());
    if (m) { id = noteIdScalar(m[1]); field = { from, to: to - Number(line.endsWith('\r')) }; }
    from = to + 1;
  }
  return null;
}
function idAtPoint(b: EdBuffer): string | null {
  if (!Markdown.isMarkdown(b)) return null;
  const rope = b.rope, fm = frontMatter(rope);
  let level = 7;
  for (let pos = bol(rope, b.pt); pos > (fm?.end ?? -1);) {
    const end = eol(rope, pos), line = rope.slice(pos, end), heading = Markdown.headingOnLine(b, pos, end, line);
    if (heading && heading < level) {
      const id = Markdown.headingIdentifier(line);
      if (id) return id;
      level = heading;
      if (level === 1) break;
    }
    if (!pos) break;
    pos = bol(rope, pos - 1);
  }
  return fm?.id ?? null;
}

function idPosition(view: { rope: Rope; ver?: number }, id: string) {
  const r = view.rope, fm = frontMatter(r);
  if (fm?.id === id) return 0;
  return Markdown.headingIdPosition(view, fm ? fm.end + 1 : 0, id);
}
function gotoId(b: EdBuffer, id: string | null) {
  const pos = id ? idPosition(b, id) : 0;
  b.pt = Math.max(0, pos);
  if (pos > 0) { Markdown.reveal(b, pos); Ed.E.recenter = 'center'; }
}
async function findId(id: string, local = false): Promise<NotesLocation | null> {
  if (!NOTE_ID.test(id)) return null;
  const served = !local && attached(), open = new Set<string>();
  for (const b of Ed.E.buffers) {
    if (!b.file || !markdownFile(b.file) || !!b.shared !== !!served) continue;
    open.add(b.file);
    const pos = idPosition(b, id);
    if (pos >= 0) return { buffer: b, pos };
  }
  if (served) {
    const r = await Ed.sync.call({ cmd: 'notes-file-by-id', args: [id] });
    const hit = r.value;
    return hit && typeof hit === 'object' && 'path' in hit && 'line' in hit && typeof hit.path === 'string' && typeof hit.line === 'number'
      ? { path: hit.path, line: hit.line } : null;
  }
  if (L.fnOrNull(intern('%local-note-id-location'))) {
    const hit = L.call('%local-note-id-location', [id]);
    return Array.isArray(hit) && typeof hit[0] === 'string' && typeof hit[1] === 'number'
      ? { path: hit[0], line: hit[1] } : null;
  }
  for (const path of Ed.Store.list()) {
    if (!markdownFile(path) || open.has(path)) continue;
    const text = Ed.Store.get(path);
    if (!text?.includes(id)) continue;
    const rope = Rope.from(text), pos = idPosition({ rope }, id);
    if (pos >= 0) return { path, line: rope.lineOf(pos) };
  }
  return null;
}

CMD('note-id-get-create', '', '', 'Give the current Markdown note an ID in its front matter, and return it.', () => {
  const b = Ed.E.current;
  if (b.mode !== 'markdown-mode') return signal('user-error', 'Not a Markdown note');
  const fm = frontMatter(b.rope);
  if (fm?.id) return fm.id;
  const id = crypto.randomUUID(), point = b.pt, pos = fm?.field?.from ?? fm?.insert ?? 0, end = fm?.field?.to ?? pos;
  const text = fm?.field ? `id: ${id}` : fm ? `id: ${id}${fm.newline}` : `---\nid: ${id}\n---\n\n`;
  Ed.replaceText(b, pos, end, text);
  b.pt = point >= end ? point + text.length - (end - pos) : point > pos ? pos + text.length : point;
  Ed.message(id);
  return id;
});
D('note-id-get', '', 'The front matter ID of the current Markdown note, or #f.', () => {
  const b = Ed.E.current; return b.mode === 'markdown-mode' && (frontMatter(b.rope)?.id ?? false);
});

const slugOf = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').toLowerCase();
const filename = '%<%Y%m%d%H%M%S>-${slug}.md';
const dailyFile = '%<%Y-%m-%d>.md';
L.defvar('note-directory', '', 'Note directory relative to the notes root.');
L.defvar('dailies-directory', 'daily/', 'Daily note directory relative to the notes root.');
L.defvar('note-capture-templates', listOf([
  listOf(['n', 'note', filename, '%?', L.NIL]),
  listOf(['c', 'concept', filename, '## Claim\n%?\n\n## Context\n\n## Links\n', listOf(['concept'])]),
  listOf(['p', 'project', '%<%Y%m%d%H%M%S>-project-${slug}.md', '## Outcome\n%?\n\n## Notes\n\n## Links\n', listOf(['project'])]),
  listOf(['s', 'source', `references/${filename}`, '## Summary\n%?\n\n## Notes\n\n## Links\n', listOf(['source'])]),
]), 'Markdown templates as (KEY DESCRIPTION FILE BODY TAGS), with automatic YAML front matter.');
L.defvar('dailies-capture-templates', listOf([
  listOf(['d', 'daily', dailyFile, '## %<%H:%M>\n\n%?', L.NIL]),
]), 'Daily Markdown templates as (KEY DESCRIPTION FILE BODY TAGS); the first entry defines the daily note.');
const dirOf = (name: string) => { const d = String(L.get(name) || ''); return d && d.replace(/\/?$/, '/'); };

D('journal-file-name', 'DAY', 'The Markdown journal page of DAY (YYYY-MM-DD) under notes-directory.',
  ([day]: SchemeValue[]) => `${dirOf('notes-directory')}journal/${L.S.str(day)}.md`);
CMD('journal-today', '', '', 'Open today’s journal page, journal/YYYY-MM-DD.md under notes-directory.',
  () => L.call('find-file', [L.call('journal-file-name', [L.call('journal-day-string')])]));
L.put(intern('journal-today'), 'evil-repeat', intern('abort'));

function templates(name: string): NoteTemplate[] {
  const ts = arr(L.get(name) ?? L.NIL).map(row => {
    const [key, desc, file, body, tags] = arr(row);
    return { key: L.S.str(key), desc: L.S.str(desc), file: L.S.str(file), body: L.S.str(body), tags: arr(tags ?? L.NIL).map(t => L.S.str(t)) };
  });
  return ts.length ? ts : signal('user-error', `No ${name}`);
}

async function makeFile(file: string, text: string) {
  if (!attached()) {
    if (Ed.Store.get(file) !== null || Ed.E.buffers.some(b => b.file === file)) return false;
    if (!Ed.Store.set(file, text)) return signal('file-error', `Cannot save ${file}`);
    return true;
  }
  if (Ed.sync.state !== 'online') return signal('user-error', 'Reconnect to edwind to create a note.');
  const stat = { cmd: 'fs-stat', args: [{ path: file }] };
  let existing = await Ed.sync.call(stat);
  if (existing.error && existing.error.condition !== 'bad_request')
    return signal('file-error', `Cannot check ${file}: ${existing.error.report}`);
  if ((existing.value as { entry?: unknown } | undefined)?.entry) return false;
  const b = await Ed.sync.open(file, { create: true }).catch(e => signal('file-error', `Cannot create ${file}: ${Ed.errorText(e)}`));
  if (!b || b.rope.length) return false;
  /* fs-stat needs an existing parent. A notes-relative open may have just made it.
     Still check for an existing empty file before inserting the template. */
  if (existing.error) {
    existing = await Ed.sync.call(stat);
    if (existing.error) return signal('file-error', `Cannot check ${file}: ${existing.error.report}`);
    if ((existing.value as { entry?: unknown } | undefined)?.entry || b.rope.length) return false;
  }
  Ed.replaceText(b, 0, 0, text);
  const r = await Ed.sync.save(b);
  if (r.error) return signal('file-error', `Cannot save ${file}: ${r.error.report}`);
  return true;
}

async function capture(dir: string, tpl: NoteTemplate, title: string, when: Date) {
  const id = crypto.randomUUID(), fields: Record<string, string> = { title: title.replace(/[\r\n]+/g, ' '), slug: slugOf(title), id };
  const file = dirOf(dir) + tpl.file.replace(/%<([^>]+)>|\$\{(\w+)\}/g, (_, f, k) => f ? strftime(f, when) : fields[k] ?? '');
  if (!markdownFile(file)) return signal('user-error', 'A note template must target a Markdown file');
  const cursorMarker = /%<([^>]+)>|\$\{(\w+)\}|%\?/g;
  const head = `---\nid: ${id}\ntitle: ${JSON.stringify(fields.title)}\ncreated: ${JSON.stringify(strftime('%FT%T%z', when))}\ntags: ${JSON.stringify(tpl.tags)}\n---\n\n`;
  let body = '', from = 0, cursor: number | undefined;
  for (let m; (m = cursorMarker.exec(tpl.body));) {
    body += tpl.body.slice(from, m.index);
    from = cursorMarker.lastIndex;
    if (m[1]) body += strftime(m[1], when);
    else if (m[2]) body += fields[m[2]] ?? '';
    else cursor ??= head.length + body.length;
  }
  body += tpl.body.slice(from);
  const made = await makeFile(file, head + body + (body && !body.endsWith('\n') ? '\n' : ''));
  return { id, file, cursor: cursor ?? head.length + body.length, made };
}

async function createNote(title: string) {
  const ts = templates('note-capture-templates');
  const key = ts.length === 1 ? ts[0].key : await keyOf('Capture template: ' + ts.map(t => `[${t.key}] ${t.desc}`).join('  ') + ' ', ts.map(t => t.key));
  const tpl = ts.find(t => t.key === key)!;
  const note = await capture('note-directory', tpl, title, Notes.now());
  if (!note.made) return signal('user-error', `${note.file} already exists`);
  return note;
}
async function gotoDaily(d: Date) {
  const now = Notes.now(), when = addDays(d, 0);
  when.setHours(now.getHours(), now.getMinutes(), now.getSeconds());
  const made = await capture('dailies-directory', templates('dailies-capture-templates')[0], ymd(d), when);
  const b = await visitNote(made.file);
  if (made.made && b instanceof Ed.Buffer) b.pt = Math.min(made.cursor, b.rope.length);
  return false;
}
CMD('dailies-goto-today', '', '', 'Visit today’s Markdown daily note, creating it if needed.', () => gotoDaily(Notes.now()));
CMD('dailies-goto-date', async () => [ymd((await readDate('Daily for date (default today): ')).date)], 'DATE', 'Visit the Markdown daily note for DATE.', ([s]: SchemeValue[]) => {
  const d = parseDate(L.S.str(s));
  return d ? gotoDaily(d.date) : signal('user-error', `Not a date: ${s}`);
});
for (const name of ['dailies-goto-today', 'dailies-goto-date', 'note-id-get-create']) L.put(intern(name), 'evil-repeat', intern('abort'));

const Notes: NotesApi = { now: () => new Date(), strftime, parseDate, readDate, keyOf, addDays, createNote, visitNote, findId, idAtPoint, gotoId };
globalThis.Notes = Notes;
})();
