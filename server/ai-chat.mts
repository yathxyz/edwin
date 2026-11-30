// A plain chat is a view of a session log plus one transient stream. It is never a prompt buffer.
import { randomUUID } from 'node:crypto';
import { readPiChat } from './ai-import.mts';
import type { LegacyChat } from './ai-import.mts';
import type { installAiSessions } from './ai-session.mts';
import type { SBuf } from './buffers.mts';
import type { EdBuffer, SchemeValue, Server } from './main.mts';
import type { SchemeGen } from './threads.mts';

type View = { id: string; name: string; label: string; session: SchemeValue; buffer: SBuf | null; pending: string[] | null };
const BATCH_CHARS = 64 * 1024;

export function installAiChat(server: Server, sessions: ReturnType<typeof installAiSessions>) {
  const { Ed, L, threads, buffers } = server, { S } = L;
  const views = new Map<SchemeValue, View>(), byId = new Map<string, View>();
  const error = (text: string) => new S.SchemeError('user-error', text, []);
  const field = (value: SchemeValue, key: string) => S.arr(value).find((p: SchemeValue) => p.car === S.intern(key))?.cdr;
  const cleanLabel = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 80) || 'Chat';
  let serial = 0;

  function display(view: View): string {
    const parts = [`AI chat — ${view.label}\n`];
    for (const message of S.arr(sessions.history(view.session))) {
      const role = field(message, 'role')?.name;
      parts.push(`\n${role === 'user' ? 'You' : role === 'assistant' ? 'Assistant' : 'Context'}:\n`, field(message, 'text'), '\n');
    }
    if (view.pending) for (const part of view.pending) parts.push(part);
    return parts.join('');
  }
  function exportMarkdown(view: View): string {
    const parts = [`# AI chat — ${view.label.replace(/[\\`*_[\]<>#]/g, '\\$&')}`];
    for (const message of S.arr(sessions.history(view.session))) {
      const role = field(message, 'role')?.name;
      const heading = role === 'user' ? 'You' : role === 'assistant' ? 'Assistant' : 'Context';
      parts.push(`## ${heading}\n\n${L.call('%ai-chat-markdown', [field(message, 'text'), true])}`);
    }
    return parts.join('\n\n') + '\n';
  }
  function edit(sb: SBuf, start: number, remove: number, text: string) {
    for (let at = 0; at < remove;) {
      const count = Math.min(remove - at, BATCH_CHARS);
      const entry = buffers.seq.applyBatch(sb, [[start, sb.ed.rope.slice(start, start + count), '']], { kind: 'server', thread: 'AI chat' });
      void buffers.seq.commit(sb, entry, null).catch(report);
      at += count;
    }
    for (let at = 0; at < text.length;) {
      let end = Math.min(text.length, at + BATCH_CHARS);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const entry = buffers.seq.applyBatch(sb, [[start + at, '', text.slice(at, end)]], { kind: 'server', thread: 'AI chat' });
      void buffers.seq.commit(sb, entry, null).catch(report);
      at = end;
    }
    sb.ed.modified = false;
  }
  function report() { server.log.warn('ai', { event: 'chat view could not be refreshed' }); }
  function refresh(view: View) {
    const sb = view.buffer;
    if (!sb) return;
    const old = sb.text, text = display(view);
    let at = 0;
    while (at < old.length && at < text.length && old.charCodeAt(at) === text.charCodeAt(at)) at++;
    if (at < old.length || at < text.length) edit(sb, at, old.length - at, text.slice(at));
  }
  function viewFor(session: SchemeValue, explicit?: EdBuffer): View {
    if (!sessions.isSession(session)) throw error('Expected an AI session');
    let view = views.get(session);
    if (view && explicit && view.buffer?.ed !== explicit && (view.buffer || view.name !== explicit.name))
      throw error('Use the existing view of this AI session');
    if (!view) {
      const label = cleanLabel(sessions.label(session));
      let name = explicit?.name || `*AI Chat ${++serial}: ${label}*`;
      while (!explicit && (byId.has(`name:${name}`) || Ed.getBuffer(name))) name = `*AI Chat ${++serial}: ${label}*`;
      if (explicit && (!/^\*[^\n]+\*$/.test(name) || explicit.file || explicit.rope.length || buffers.ofEd(explicit) || byId.has(`name:${name}`)))
        throw error('AI chat needs a new empty named buffer or the existing session view');
      const id = `name:${name}`;
      view = { id, name, label, session, buffer: null, pending: null };
      views.set(session, view); byId.set(id, view);
    }
    if (!view.buffer) {
      if (!explicit && Ed.getBuffer(view.name)) throw error('The AI chat view name is already in use');
      const sb = buffers.create({ id: view.id, jid: randomUUID(), name: view.name, file: null, text: display(view), special: true });
      sb.ed.mode = 'special-mode';
      const meta = sb.meta.bind(sb);
      sb.meta = () => ({ ...meta(), modified: false });
      sb.setReadOnly('AI chat is a view of the session log');
      view.buffer = sb;
      // For an existing, formerly unshared buffer, create leaves its text alone.
      refresh(view);
    }
    return view;
  }
  function begin(view: View, backend: string) {
    if (view.pending) throw error('This AI session is already streaming');
    const pending = [`\nAssistant (${cleanLabel(backend)}, pending):\n`];
    view.pending = pending; refresh(view);
    return {
      write(text: string) {
        pending.push(text);
        if (view.buffer) edit(view.buffer, view.buffer.ed.rope.length, 0, text);
      },
      close() { view.pending = null; try { refresh(view); } catch { report(); } },
    };
  }
  sessions.onChange(session => {
    const view = views.get(session);
    if (view) try { refresh(view); } catch { report(); }
  });
  buffers.on('killed', sb => {
    const view = byId.get(sb.id);
    if (view?.buffer === sb) view.buffer = null;
  });
  function* imported(data: LegacyChat): SchemeGen {
    if (!data.messages.length) throw error('No conversation text was found in that chat');
    const session = yield* sessions.create(cleanLabel(data.label), false, false);
    for (const { role, content } of data.messages) {
      yield* sessions.append(session, 'message', L.call('ai-message', [S.intern(role), content, S.intern('ai-imported-source')]));
    }
    return viewFor(session).id;
  }
  const inThread = (name: string, body: () => SchemeGen) => threads.spawn(body, { name, debugOnError: false }).done;
  server.defineCommand('ai-chat-new-view', async (_, [label]) => ({ value: await inThread('New AI chat', function* () {
    return viewFor(yield* sessions.create(cleanLabel(S.str(label, 'ai-chat')), false, false)).id;
  }) }));
  server.defineCommand('ai-chat-view-list', () => ({ value: [...byId.keys()].reverse() }));
  server.defineCommand('ai-chat-reopen-view', (_, [id]) => {
    const view = typeof id === 'string' && byId.get(id);
    if (!view) throw error('No such AI chat');
    return { value: viewFor(view.session).id };
  });
  server.defineCommand('ai-chat-export-markdown', (client, [id]) => {
    const view = typeof id === 'string' && byId.get(id);
    if (!view || !view.buffer || !client.buffers.has(view.buffer)) throw error('Open an AI chat view before exporting it');
    return { value: exportMarkdown(view) };
  });
  server.defineCommand('ai-chat-import-pi-view', async (_, [name]) => {
    const parsed = readPiChat(server, S.str(name, 'ai-chat-import-pi'));
    return { value: await inThread('Import pi log', () => imported(parsed)) };
  });
  return { viewFor, begin, sessionAt(buffer: EdBuffer) {
    const view = byId.get(`name:${buffer.name}`);
    return view && view.buffer?.ed === buffer ? view.session : false;
  } };
}
