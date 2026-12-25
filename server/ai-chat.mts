// A plain chat is a view of a session log plus one transient stream. It is never a prompt buffer.
import type { AiOwner } from './ai-owner.mts';
import type { LegacyChat } from './ai-import.mts';
import type { installAiSessions } from './ai-session.mts';
import type { EdBuffer, SchemeValue } from './main.mts';
import type { SchemeGen } from './threads.mts';

type View = { id: string; name: string; label: string; session: SchemeValue; buffer: EdBuffer | null;
  /** The answer being received; once OVER it stays until it is in the log, or its job ends without it. */
  pending: { parts: string[]; over: boolean } | null };

export function installAiChat(server: AiOwner, sessions: ReturnType<typeof installAiSessions>) {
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
    if (view.pending) { for (const part of view.pending.parts) parts.push(part); parts.push('\n'); }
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
    const inPair = (part: string, i: number) => /[\uDC00-\uDFFF]/.test(part.charAt(i)); // An edit may not cut a pair.
    let at = 0, end = 0;
    while (at < old.length && at < text.length && old.charCodeAt(at) === text.charCodeAt(at)) at++;
    if (inPair(old, at) || inPair(text, at)) at--;
    // What follows the change is kept, and with it the place of a reader there.
    const most = Math.min(old.length, text.length) - at;
    while (end < most && old.charCodeAt(old.length - end - 1) === text.charCodeAt(text.length - end - 1)) end++;
    if (inPair(old, old.length - end)) end--;
    if (at + end < old.length || at + end < text.length) buffers.editChat(buffer, at, old.length - end - at, text.slice(at, text.length - end));
  }
  function viewFor(session: SchemeValue, explicit?: EdBuffer): View {
    if (!sessions.isSession(session)) throw error('Expected an AI session');
    let view = views.get(session);
    if (view && explicit && view.buffer !== explicit && (view.buffer || view.name !== explicit.name))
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
      view.buffer = buffers.createChat(view.id, view.name, display(view));
      // An existing, formerly ordinary buffer may have retained its old text.
      refresh(view);
    }
    return view;
  }
  function begin(view: View, backend: string, job: EdJob<SchemeValue>) {
    if (view.pending && !view.pending.over) throw error('This AI session is already streaming');
    const pending = { parts: [`\nAssistant (${cleanLabel(backend)}, pending):\n`], over: false };
    view.pending = pending; refresh(view);
    const drop = () => { if (view.pending === pending) { view.pending = null; try { refresh(view); } catch { report(); } } };
    void job.promise.then(drop, drop);
    return {
      write(text: string) {
        pending.parts.push(text);
        if (view.buffer) buffers.editChat(view.buffer, view.buffer.rope.length - 1, 0, text);
      },
      close() { pending.over = true; },
    };
  }
  sessions.onChange(session => {
    const view = views.get(session);
    if (view?.pending?.over) view.pending = null;
    if (view) try { refresh(view); } catch { report(); }
  });
  buffers.onKilled(buffer => {
    const view = byId.get(`name:${buffer.name}`);
    if (view && view.buffer === buffer) view.buffer = null;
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
    if (!view || !view.buffer || !buffers.mayExport(client, view.buffer)) throw error('Open an AI chat view before exporting it');
    return { value: exportMarkdown(view) };
  });
  if (server.readPiChat) {
    const readPiChat = server.readPiChat;
    server.defineCommand('ai-chat-import-pi-view', async (_, [name]) => {
      const parsed = readPiChat(S.str(name, 'ai-chat-import-pi'));
      return { value: await inThread('Import pi log', () => imported(parsed)) };
    });
  }
  return { viewFor, begin, sessionAt(buffer: EdBuffer) {
    const view = byId.get(`name:${buffer.name}`);
    return view && view.buffer === buffer ? view.session : false;
  } };
}
