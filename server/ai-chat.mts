// A plain chat is a view of a session log plus one transient stream. It is never a prompt buffer.
import type { AiOwner } from './ai-owner.mts';
import type { LegacyChat } from './ai-import.mts';
import type { installAiSessions } from './ai-session.mts';
import type { EdBuffer, SchemeValue } from './main.mts';
import type { SchemeGen } from './threads.mts';

// OWNER is the principal that made the view; native Edwin and daemon-made views have none and are shared.
type View = { id: string; name: string; label: string; session: SchemeValue; buffer: EdBuffer | null; pending: string[] | null; owner?: string };

export function installAiChat(server: AiOwner, sessions: ReturnType<typeof installAiSessions>) {
  const { Ed, L, threads, buffers } = server, { S } = L;
  const views = new Map<SchemeValue, View>(), byId = new Map<string, View>();
  const error = (text: string) => new S.SchemeError('user-error', text, []);
  const field = (value: SchemeValue, key: string) => S.arr(value).find((p: SchemeValue) => p.car === S.intern(key))?.cdr;
  const cleanLabel = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 80) || 'Chat';
  const refusal = 'not-owner: another identity owns this AI chat';
  const notOwner = () => new S.SchemeError('not-owner', refusal, []);
  const refused = { error: { condition: 'not-owner', report: refusal, restarts: [], backtrace: [] } };
  const mine = (view: View, owner?: string) => !owner || !view.owner || view.owner === owner;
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
  function report() { server.log.warn('ai', { event: 'chat view could not be refreshed' }); }
  function refresh(view: View) {
    const buffer = view.buffer;
    if (!buffer) return;
    const old = buffer.text, text = display(view);
    let at = 0;
    while (at < old.length && at < text.length && old.charCodeAt(at) === text.charCodeAt(at)) at++;
    if (at < old.length || at < text.length) buffers.editChat(buffer, at, old.length - at, text.slice(at));
  }
  function viewFor(session: SchemeValue, explicit?: EdBuffer, owner = threads.current?.client?.principal): View {
    if (!sessions.isSession(session)) throw error('Expected an AI session');
    let view = views.get(session);
    if (view && !mine(view, owner)) throw notOwner();
    if (view && explicit && view.buffer !== explicit && (view.buffer || view.name !== explicit.name))
      throw error('Use the existing view of this AI session');
    if (!view) {
      const label = cleanLabel(sessions.label(session));
      let name = explicit?.name || `*AI Chat ${++serial}: ${label}*`;
      while (!explicit && (byId.has(`name:${name}`) || Ed.getBuffer(name))) name = `*AI Chat ${++serial}: ${label}*`;
      if (explicit && (!/^\*[^\n]+\*$/.test(name) || explicit.file || explicit.rope.length || buffers.ofEd(explicit) || byId.has(`name:${name}`)))
        throw error('AI chat needs a new empty named buffer or the existing session view');
      const id = `name:${name}`;
      view = { id, name, label, session, buffer: null, pending: null, ...owner && { owner } };
      views.set(session, view); byId.set(id, view);
    }
    if (!view.buffer) {
      if (!explicit && Ed.getBuffer(view.name)) throw error('The AI chat view name is already in use');
      view.buffer = buffers.createChat(view.id, view.name, display(view), view.owner);
      // An existing, formerly ordinary buffer may have retained its old text.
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
        if (view.buffer) buffers.editChat(view.buffer, view.buffer.rope.length, 0, text);
      },
      close() { view.pending = null; try { refresh(view); } catch { report(); } },
    };
  }
  sessions.onChange(session => {
    const view = views.get(session);
    if (view) try { refresh(view); } catch { report(); }
  });
  buffers.onKilled(buffer => {
    const view = byId.get(`name:${buffer.name}`);
    if (view && view.buffer === buffer) view.buffer = null;
  });
  function* imported(data: LegacyChat, owner?: string): SchemeGen {
    if (!data.messages.length) throw error('No conversation text was found in that chat');
    const session = yield* sessions.create(cleanLabel(data.label), false, false);
    for (const { role, content } of data.messages) {
      yield* sessions.append(session, 'message', L.call('ai-message', [S.intern(role), content, S.intern('ai-imported-source')]));
    }
    return viewFor(session, undefined, owner).id;
  }
  const inThread = (name: string, body: () => SchemeGen) => threads.spawn(body, { name, debugOnError: false }).done;
  server.defineCommand('ai-chat-new-view', async (client, [label]) => ({ value: await inThread('New AI chat', function* () {
    return viewFor(yield* sessions.create(cleanLabel(S.str(label, 'ai-chat')), false, false), undefined, client.principal).id;
  }) }));
  server.defineCommand('ai-chat-view-list', client => ({ value: [...byId.values()].filter(view => mine(view, client.principal)).map(view => view.id).reverse() }));
  server.defineCommand('ai-chat-reopen-view', (client, [id]) => {
    const view = typeof id === 'string' && byId.get(id);
    if (view && !mine(view, client.principal)) return refused;
    if (!view) throw error('No such AI chat');
    return { value: viewFor(view.session, undefined, client.principal).id };
  });
  server.defineCommand('ai-chat-export-markdown', (client, [id]) => {
    const view = typeof id === 'string' && byId.get(id);
    if (view && !mine(view, client.principal)) return refused;
    if (!view || !view.buffer || !buffers.mayExport(client, view.buffer)) throw error('Open an AI chat view before exporting it');
    return { value: exportMarkdown(view) };
  });
  if (server.readPiChat) {
    const readPiChat = server.readPiChat;
    server.defineCommand('ai-chat-import-pi-view', async (client, [name]) => {
      const parsed = readPiChat(S.str(name, 'ai-chat-import-pi'));
      return { value: await inThread('Import pi log', () => imported(parsed, client.principal)) };
    });
  }
  return { viewFor, begin, sessionAt(buffer: EdBuffer) {
    const view = byId.get(`name:${buffer.name}`);
    return view && view.buffer === buffer ? view.session : false;
  } };
}
