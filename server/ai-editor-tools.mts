// Only buffers explicitly supplied by the Scheme caller enter this tool scope.
import fs from 'node:fs';
import { canonicalFilePath, under } from './paths.mts';
import type { EdBuffer, SchemeValue, Server } from './main.mts';
import type { installAiTools } from './ai-tools.mts';

type Tools = ReturnType<typeof installAiTools>;
export type CapturedBuffer = { buffer: EdBuffer; file: string; name: string; dev: bigint; ino: bigint };
const READ_LIMIT = 30_000, CHANGE_LIMIT = 4096;

export function installAiEditorTools(server: Server, tools: Tools, resources: (scope: SchemeValue) => Map<string, CapturedBuffer> | undefined,
  checkSourceFile: (file: string) => string | null, checkLocalToolFile: (scope: SchemeValue, file: string) => string) {
  const { Ed, L } = server, { S } = L;
  const sym = (name: string) => S.intern(name);
  const field = (args: SchemeValue, name: string) => S.arr(args).find((p: SchemeValue) => p.car === sym(name))?.cdr;
  const error = (text: string) => new S.SchemeError('user-error', text, []);
  const schema = (...names: string[]) => S.listOf(names.map(name => S.cons(sym(name), sym('string'))));
  const capture = (buffers: SchemeValue, project: SchemeValue) => {
    const found = new Map<string, CapturedBuffer>();
    let n = 0, node = buffers;
    const root = typeof project === 'string' ? canonicalFilePath(project) : null;
    while (node instanceof S.Pair) {
      if (++n > 8) throw error('AI tool scope takes at most eight buffers');
      const b = Ed.toBuffer(node.car);
      if (!Ed.E.buffers.includes(b) || !b.file || b.fileFormat?.binary) throw error('AI tools take live file buffers only');
      const file = checkSourceFile(b.file);
      if (!file || file !== b.file || root && !under(file, root)) throw error('AI tool buffer is outside its canonical scope');
      const { dev, ino } = fs.statSync(file, { bigint: true });
      found.set(b.name, { buffer: b, file, name: b.name, dev, ino }); node = node.cdr;
    }
    if (node !== S.NIL) throw error('AI tool resources must be a list of buffers');
    return found;
  };
  const live = (scope: SchemeValue, { buffer, file, name, dev, ino }: CapturedBuffer) => {
    if (!Ed.E.buffers.includes(buffer) || buffer.name !== name || buffer.file !== file || buffer.fileFormat?.binary) return false;
    try {
      if (checkLocalToolFile(scope, file) !== file) return false;
      const current = fs.statSync(file, { bigint: true });
      return current.dev === dev && current.ino === ino;
    } catch { return false; }
  };
  const select = (scope: SchemeValue, name: unknown) => {
    const target = typeof name === 'string' ? resources(scope)?.get(name) : undefined;
    if (!target || !live(scope, target)) throw error('Buffer is not in the approved scope');
    return target;
  };
  const replace = (scope: SchemeValue, args: { name?: unknown; old?: unknown; new?: unknown }) => {
    const { old, new: replacement } = args, { buffer, file } = select(scope, args.name);
    if (typeof old !== 'string' || !old.length || typeof replacement !== 'string' || old.length + replacement.length > CHANGE_LIMIT)
      throw error('Replacement must name nonempty old text and fit the review limit');
    Ed.checkRO(buffer);
    const start = buffer.rope.indexOf(old);
    if (start < 0 || buffer.rope.indexOf(old, start + 1) >= 0) throw error('Old text must occur exactly once');
    return { buffer, file, start, old, replacement };
  };
  const insert = (scope: SchemeValue, args: { name?: unknown; text?: unknown }) => {
    const { buffer, file } = select(scope, args.name), { text } = args;
    if (typeof text !== 'string' || !text.length || text.length > CHANGE_LIMIT) throw error('Insertion must fit the review limit');
    Ed.checkRO(buffer);
    return { buffer, file, start: buffer.pt, old: '', replacement: text };
  };
  const change = (name: string, description: string, isInsert: boolean) => {
    const get = isInsert ? insert : replace;
    const shape = isInsert ? schema('name', 'text') : schema('name', 'old', 'new');
    return tools.make(name, description, shape, sym('write'), ([args, scope]: SchemeValue[]) => {
      const { buffer, start, old, replacement } = get(scope, { name: field(args, 'name'), old: field(args, 'old'),
        new: field(args, 'new'), text: field(args, 'text') });
      if (old !== replacement) Ed.applyBackgroundEdit(buffer, start, start + old.length, replacement);
      return isInsert ? `Inserted ${replacement.length} characters.` : `Replaced ${old.length} characters with ${replacement.length}.`;
    }, (args, scope) => {
      const { buffer, file, start, old, replacement } = get(scope, args), rev = buffer.ver;
      return { preview: Ed.aiRewriteDiff(file, old, replacement, start), check() {
        const now = get(scope, args);
        if (now.buffer !== buffer || buffer.ver !== rev || now.start !== start) throw error('The approved buffer change is stale');
      } };
    }, 'edwin-buffer-v1');
  };
  const local = new Map<string, SchemeValue>([
    ['list_buffers', tools.make('list_buffers', 'List the open buffers explicitly shared for this turn.', S.NIL, sym('read'),
      ([, scope]: SchemeValue[]) => {
        const shared = [...(resources(scope)?.values() ?? [])].filter(c => live(scope, c));
        if (!shared.length) return '';
        const sources = L.call('ai-sources', shared.map(c => L.call('ai-region', [c.buffer, 1, 1])));
        return L.call('ai-tool-result', [shared.map(c => c.name).join('\n'), sources]);
      }, undefined, 'edwin-buffer-v1')],
    ['read_buffer', tools.make('read_buffer', 'Read at most 30000 characters of an explicitly shared buffer by name.', schema('name'), sym('read'),
      ([args, scope]: SchemeValue[]) => {
        const { buffer } = select(scope, field(args, 'name'));
        const end = Math.min(buffer.rope.length, READ_LIMIT), snapshot = L.call('ai-region', [buffer, 1, end + 1]);
        const text = field(snapshot, 'text') + (end < buffer.rope.length ? '\n[cut]' : '');
        return L.call('ai-tool-result', [text, snapshot]);
      }, undefined, 'edwin-buffer-v1')],
    ['edit_buffer', change('edit_buffer', 'Replace exactly one occurrence of old with new in a shared buffer.', false)],
    ['insert_text', change('insert_text', 'Insert text at point in an explicitly shared buffer, without saving it.', true)],
  ]);
  return { capture, local };
}
