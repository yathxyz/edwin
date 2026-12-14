/* Local Markdown notes and calendar input shared by Brain commands. */
type NotesLocation = { buffer: EdBuffer; pos: number } | { path: string; line: number };
interface NoteTemplate { key: string; desc: string; file: string; body: string; tags: string[] }
interface NotesApi {
  keyOf(prompt: string, keys: string[]): Promise<string>;
  journalSource(buffer: EdBuffer): BrainJournalDraft | undefined;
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
/* The journal fences follow text into comparison and task capture buffers. */
const journalSource = (b: EdBuffer) => b.brainNote?.journal ?? b.brainJournalComparison ?? b.capture?.journal;
D('%notes-journal-date', '', 'Authored date of the current private journal context, or #f.', () => {
  const b = Ed.E.current;
  return (journalSource(b) ?? (b.excerpt?.source && journalSource(b.excerpt.source)))?.date ?? false;
});
async function keyOf(prompt: string, keys: string[]) {
  const c = await Ed.readChar(prompt), k = L.chr(c) ?? String(c);
  return keys.includes(k) ? k : signal('user-error', `Invalid key ${k}`);
}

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
L.defvar('note-directory', '', 'Note directory relative to the notes root.');
L.defvar('note-capture-templates', listOf([
  listOf(['n', 'note', filename, '%?', L.NIL]),
  listOf(['c', 'concept', filename, '## Claim\n%?\n\n## Context\n\n## Links\n', listOf(['concept'])]),
  listOf(['p', 'project', '%<%Y%m%d%H%M%S>-project-${slug}.md', '## Outcome\n%?\n\n## Notes\n\n## Links\n', listOf(['project'])]),
  listOf(['s', 'source', `references/${filename}`, '## Summary\n%?\n\n## Notes\n\n## Links\n', listOf(['source'])]),
]), 'Markdown templates as (KEY DESCRIPTION FILE BODY TAGS), with automatic YAML front matter.');
const dirOf = (name: string) => { const d = String(L.get(name) || ''); return d && d.replace(/\/?$/, '/'); };

D('journal-file-name', 'DAY', 'The Markdown journal page of DAY (YYYY-MM-DD) under notes-directory.',
  ([day]: SchemeValue[]) => `${dirOf('notes-directory')}journal/${L.S.str(day)}.md`);
CMD('journal-today', '', '', 'Open today’s journal page, journal/YYYY-MM-DD.md under notes-directory.',
  () => L.call('find-file', [L.call('journal-file-name', [L.call('journal-day-string')])]));
L.put(intern('journal-today'), 'evil-repeat', intern('abort'));

function templates(): NoteTemplate[] {
  const ts = arr(L.get('note-capture-templates') ?? L.NIL).map(row => {
    const [key, desc, file, body, tags] = arr(row);
    return { key: L.S.str(key), desc: L.S.str(desc), file: L.S.str(file), body: L.S.str(body), tags: arr(tags ?? L.NIL).map(t => L.S.str(t)) };
  });
  return ts.length ? ts : signal('user-error', 'No note-capture-templates');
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

async function capture(tpl: NoteTemplate, title: string) {
  const when = L.call('current-time'), strftime = (f: string) => L.S.str(L.call('notes--strftime', [f, when]));
  const id = crypto.randomUUID(), fields: Record<string, string> = { title: title.replace(/[\r\n]+/g, ' '), slug: slugOf(title), id };
  const file = dirOf('note-directory') + tpl.file.replace(/%<([^>]+)>|\$\{(\w+)\}/g, (_, f, k) => f ? strftime(f) : fields[k] ?? '');
  if (!markdownFile(file)) return signal('user-error', 'A note template must target a Markdown file');
  const cursorMarker = /%<([^>]+)>|\$\{(\w+)\}|%\?/g;
  const head = `---\nid: ${id}\ntitle: ${JSON.stringify(fields.title)}\ncreated: ${JSON.stringify(strftime('%FT%T%z'))}\ntags: ${JSON.stringify(tpl.tags)}\n---\n\n`;
  let body = '', from = 0, cursor: number | undefined;
  for (let m; (m = cursorMarker.exec(tpl.body));) {
    body += tpl.body.slice(from, m.index);
    from = cursorMarker.lastIndex;
    if (m[1]) body += strftime(m[1]);
    else if (m[2]) body += fields[m[2]] ?? '';
    else cursor ??= head.length + body.length;
  }
  body += tpl.body.slice(from);
  const made = await makeFile(file, head + body + (body && !body.endsWith('\n') ? '\n' : ''));
  return { id, file, cursor: cursor ?? head.length + body.length, made };
}

async function createNote(title: string) {
  if (journalSource(Ed.E.current)) return signal('user-error', 'Journal text cannot be captured in a Markdown file; use a held Brain note.');
  const ts = templates();
  const key = ts.length === 1 ? ts[0].key : await keyOf('Capture template: ' + ts.map(t => `[${t.key}] ${t.desc}`).join('  ') + ' ', ts.map(t => t.key));
  const tpl = ts.find(t => t.key === key)!;
  const note = await capture(tpl, title);
  if (!note.made) return signal('user-error', `${note.file} already exists`);
  return note;
}
L.put(intern('note-id-get-create'), 'evil-repeat', intern('abort'));

const Notes: NotesApi = { keyOf, journalSource, createNote, visitNote, findId, idAtPoint, gotoId };
globalThis.Notes = Notes;
})();
