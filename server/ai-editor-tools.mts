// Tools for the buffers a request names, and no others.
import type { AiOwner } from './ai-owner.mts';
import type { JsonObject } from './ai-tool-schema.mts';
import type { EdBuffer } from './main.mts';
import type { Backend } from './models.mts';
import type { ToolDefinition, ToolRequest } from './ai-tools.mts';

const READ_LIMIT = 30_000, CHANGE_LIMIT = 4096;

export function installAiEditorTools(server: AiOwner, make: (tool: ToolDefinition) => void, checkFile: (backend: Backend, file: string) => string) {
  const { Ed, L } = server, { S } = L;
  const error = (text: string) => new S.SchemeError('user-error', text, []);
  const strings = (...names: string[]) => S.listOf(names.map(name => S.cons(S.intern(name), S.intern('string'))));
  const visible = (request: ToolRequest, name: string, b: EdBuffer | undefined): b is EdBuffer => {
    if (!b || !Ed.E.buffers.includes(b) || b.name !== name || b.fileFormat?.binary) return false;
    if (b.file) checkFile(request.backend, b.file);
    return true;
  };
  const select = (request: ToolRequest, name: unknown) => {
    const b = request.buffers.get(String(name));
    if (!visible(request, String(name), b)) throw error('That buffer is not one of those shared with this request');
    return b;
  };
  make({ name: 'list_buffers', description: 'List the open buffers shared with this request.', args: S.NIL, tier: 'read',
    *plan(_args, request) {
      return { *run() { return [...request.buffers].filter(([name, b]) => visible(request, name, b)).map(([name]) => name).join('\n'); } };
    } });
  make({ name: 'read_buffer', description: 'Read at most 30000 characters of a shared buffer by name.', args: strings('name'), tier: 'read',
    *plan(args, request) {
      return { *run() {
        const { rope } = select(request, args.name);
        return rope.slice(0, READ_LIMIT) + (rope.length > READ_LIMIT ? '\n[cut]' : '');
      } };
    } });
  /* TARGET finds what to replace, again right before the edit: only the change that was read is made. */
  const change = (name: string, description: string, fields: string[], target: (b: EdBuffer, args: JsonObject) => { start: number; old: string; text: string }) =>
    make({ name, description, args: strings('name', ...fields), tier: 'write', *plan(args, request) {
      const look = () => {
        const b = select(request, args.name), found = target(b, args);
        if (!(found.old + found.text) || found.old.length + found.text.length > CHANGE_LIMIT) throw error('Change between 1 and 4096 characters at a time');
        Ed.checkRO(b);
        return { b, ver: b.ver, ...found };
      };
      const { b, ver, start, old, text } = look();
      return { preview: Ed.aiRewriteDiff(b.file || b.name, old, text, start),
        *check() { const now = look(); if (now.b !== b || now.ver !== ver || now.start !== start) throw error('The buffer changed after the change was shown'); },
        *run() {
          if (old !== text) Ed.applyBackgroundEdit(b, start, start + old.length, text);
          return `Replaced ${old.length} characters with ${text.length}.`;
        } };
    } });
  change('edit_buffer', 'Replace the one occurrence of old with new in a shared buffer. It is not saved.', ['old', 'new'], (b, { old, new: text }) => {
    const start = b.rope.indexOf(String(old));
    if (!old || start < 0 || b.rope.indexOf(String(old), start + 1) >= 0) throw error('The old text must occur exactly once');
    return { start, old: String(old), text: String(text) };
  });
  change('insert_text', 'Insert text at point in a shared buffer. It is not saved.', ['text'], (b, { text }) => ({ start: b.pt, old: '', text: String(text) }));
}
