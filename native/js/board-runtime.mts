// Standalone's board commands use the live local note buffers and the shared endpoint rules.
import { BOARD_READS, boardParams, boardRead } from '../../src/board-endpoints.mts';
import type { BoardRead } from '../../src/board-endpoints.mts';
import { BoardNoteWrites } from '../../src/board-note-writes.mts';
import { appendReviews, readReviews } from '../../src/board-reviews.mts';
import { loadNotesGrammar } from '../../src/notes-index.mts';
import { standaloneReviewStorage, STANDALONE_REVIEW_HOST } from './board-review-storage.mts';
import type { StandaloneNotes } from './notes-runtime.mts';

const COMMANDS = new Set<string>([...BOARD_READS, 'notes-reviews', 'notes-reviews-append', 'notes-task', 'notes-task-set',
  'notes-journal', 'notes-append', 'notes-fill', 'notes-info', 'notes-rebuild', 'notes-grammar']);
const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
interface LocalNote { id: string; path: string; root: string; buffer: EdBuffer }

export function installStandaloneBoard(notes: StandaloneNotes, protectedPath: (file: string) => boolean) {
  const { Ed, L, __n: N } = globalThis;
  const bad = (message: string) => failure('bad_request', message);
  function check(note: LocalNote) {
    const live = notes.boardPath(note.id, false);
    if (!live || live.root !== note.root || live.path !== note.path || note.buffer.file !== note.path || !Ed.E.buffers.includes(note.buffer))
      throw failure('no_buffer', 'The board note moved or closed');
    if (protectedPath(note.path)) throw failure('refused_path', 'Protected file');
    if (note.buffer.readOnly || note.buffer.fileFormat?.binary || note.buffer.shared)
      throw failure('read_only', 'The board note is read-only');
  }
  const host = {
    grammar: () => notes.boardGrammar(),
    tasks: () => notes.derived().tasks,
    async open(raw: unknown, create: boolean): Promise<LocalNote> {
      const target = notes.boardPath(raw, create);
      if (!target) throw failure('no_buffer', 'No such board note');
      if (protectedPath(target.path)) throw failure('refused_path', 'Protected file');
      const visiting = Ed.findLocalFile(target.path);
      if (!visiting && !create && N.pathAbsent(target.path)) throw failure('no_buffer', `No such note ${target.id}`);
      const buffer = visiting ?? await Ed.openLocalFile(target.path, false);
      if (!buffer) throw failure('no_buffer', `Cannot open ${target.id}`);
      const note = { ...target, buffer };
      check(note);
      return note;
    },
    id: (note: LocalNote) => note.id,
    text: (note: LocalNote) => note.buffer.text,
    exists(id: string) {
      const target = notes.boardPath(id, false);
      return !!target && (!!Ed.findLocalFile(target.path) || !N.pathAbsent(target.path));
    },
    edit(note: LocalNote, ops: EdAppliedOp[], by: string) {
      check(note);
      Ed.withOrigin(by, () => Ed.applyBackgroundEdits(note.buffer, ops));
      notes.refresh();
    },
    async save(note: LocalNote) {
      check(note);
      await Ed.saveLocalFile(note.buffer, false);
      notes.refresh();
    },
    template(day: string) {
      const tpl = L.get('journal-template');
      if (typeof tpl === 'function') return L.callProc(tpl, [day]);
      return typeof tpl === 'string' ? tpl.replace(/<day>/g, day) : `# ${day}\n\n`;
    },
    bad,
    log(fields: Record<string, unknown>) {
      if (fields.error) console.warn('notes', fields); else console.info('notes', fields);
    },
  };
  const writes = new BoardNoteWrites<LocalNote, string>(host);
  async function perform(command: string, args: unknown[]): Promise<EdServerReply> {
    notes.refresh();
    const root = notes.boardRoot(), p = boardParams(args);
    const by = typeof p.by === 'string' && p.by && !/[\p{C}\u2028\u2029]/u.test(p.by) ? `agent:${p.by.slice(0, 128)}` : 'board';
    switch (command) {
      case 'notes-task': {
        const id = typeof args[0] === 'string' ? args[0] : p.id, task = writes.findTask(id);
        if (!task) throw bad(`no task ${id}`);
        return { value: task };
      }
      case 'notes-task-set': return writes.taskSet(p, by);
      case 'notes-journal': return writes.journal(p, by);
      case 'notes-append': return writes.append(p, by);
      case 'notes-fill': return writes.fill(p, by);
      case 'notes-reviews': return { value: readReviews(standaloneReviewStorage(root)) };
      case 'notes-reviews-append': {
        const dir = notes.boardRoot(true);
        if (!dir || protectedPath(dir)) throw failure('refused_path', 'No writable board reviews directory');
        return { value: await appendReviews(host, standaloneReviewStorage(dir), STANDALONE_REVIEW_HOST, p.reviews, () => by) };
      }
      case 'notes-grammar': return { value: loadNotesGrammar(L) };
      case 'notes-info': return { value: { root, exists: notes.boardHasDirectory(), gen: notes.gen, files: notes.files.size,
        ready: true, watch: 'sweep', worker: false } };
      case 'notes-rebuild': {
        const at = Date.now(); notes.refresh(true);
        return { value: { files: notes.files.size, ms: Date.now() - at } };
      }
      default: return { value: boardRead(notes, root, STANDALONE_REVIEW_HOST, () => notes.boardHasDirectory(), command as BoardRead, args) };
    }
  }
  let done = Promise.resolve<unknown>(undefined);
  Ed.hooks.localBoard = (command, args) => {
    if (!COMMANDS.has(command)) return undefined;
    const result = done.then(() => perform(command, args)).catch((e: unknown): EdServerReply => {
      const code = e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' ? e.code : 'error';
      return { error: { condition: code, report: Ed.errorText(e) } };
    });
    done = result;
    return result;
  };
}
