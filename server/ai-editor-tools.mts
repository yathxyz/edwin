// Tools for the buffers a request names, and no others. The buffers are in the frame that sent it, which reads and changes them
// (src/ai.ts); here is the check of their files.
import type { AiOwner } from './ai-owner.mts';
import type { JsonObject } from './ai-tool-schema.mts';
import type { SchemeValue } from './main.mts';
import type { Backend } from './models.mts';
import type { ToolDefinition, ToolRequest } from './ai-tools.mts';

/* What the frame says of a buffer. BUFFER is its place among those of the request, ID that of a buffer edwind shares. */
type Said = { buffer: number; name: string; id: string | null; file: string | null; ver: number; text: string; start: number; line: number };
type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
const READ_LIMIT = 30_000, CHANGE_LIMIT = 4096;

export function installAiEditorTools(server: AiOwner, make: (tool: ToolDefinition) => void, checkFile: (backend: Backend, file: string) => string) {
  const { Ed, L } = server, { S } = L;
  const error = (text: string) => new S.SchemeError('user-error', text, []);
  const strings = (...names: string[]) => S.listOf(names.map(name => S.cons(S.intern(name), S.intern('string'))));
  const checked = (request: ToolRequest, said: Said) => {
    const file = said.id === null ? said.file : server.buffers.live(said.id)?.file;
    if (file) checkFile(request.backend, file);
    return said;
  };
  const about = function* (request: ToolRequest, op: string, args: object) { return checked(request, (yield* request.frame(op, args)) as Said); };
  make({ name: 'list_buffers', description: 'List the open buffers shared with this request.', args: S.NIL, tier: 'read',
    *plan(_args, request) {
      return { *run(): Gen<string> {
        const shared = ((yield* request.frame('list', {})) as Said[]).filter(said => { try { return checked(request, said); } catch { return false; } });
        return shared.map(said => said.name).join('\n');
      } };
    } });
  make({ name: 'read_buffer', description: 'Read at most 30000 characters of a shared buffer by name.', args: strings('name'), tier: 'read',
    *plan({ name }, request) {
      return { *run(): Gen<string> {
        const { text } = yield* about(request, 'read', { name, limit: READ_LIMIT + 1 });
        return text.length > READ_LIMIT ? text.slice(0, READ_LIMIT) + '\n[cut]' : text;
      } };
    } });
  /* The place is found before the question. Afterwards only a buffer that has not changed since, and is still of that file, is changed. */
  const change = (name: string, description: string, args: SchemeValue, edit: (args: JsonObject) => { old: string; text: string }) =>
    make({ name, description, args, tier: 'write', *plan(args, request) {
      const { old, text } = edit(args), { name } = args;
      if (!(old + text) || old.length + text.length > CHANGE_LIMIT) throw error('Change between 1 and 4096 characters at a time');
      const { buffer, id, file, ver, start, line } = yield* about(request, 'find', { name, old });
      return { preview: Ed.aiRewriteDiff(String(name), old, text, line), *run(): Gen<string> {
        yield* request.frame('change', { buffer, was: { id, file }, ver, start, old, text });
        return `Replaced ${old.length} characters with ${text.length}.`;
      } };
    } });
  change('edit_buffer', 'Replace the one occurrence of old with new in a shared buffer. It is not saved.', strings('name', 'old', 'new'),
    args => { if (!args.old) throw error('The old text must occur exactly once'); return { old: String(args.old), text: String(args.new) }; });
  change('insert_text', 'Insert text at point in a shared buffer. It is not saved.', strings('name', 'text'), args => ({ old: '', text: String(args.text) }));
}
