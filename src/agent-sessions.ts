/* Mesh session UI: both attached and standalone frames use the same commands and metadata. */
globalThis.Ed.installAgentSessions = function (steer: boolean) {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E, H = Ed.hooks;
const { CMD, signal, intern } = L;
type Row = { sid?: string; epoch?: number; observedId?: string; waiting?: boolean; line: number };
type List = { rows: Row[]; status: string; exited: { expanded: boolean; total: number; hidden: number; line: number | null } };
/* Presentation commands run in the frame that owns the view: host pages pass a buffer id and a zero-based position,
   the Scheme commands take the buffer and a one-based position, and the page gets the presentation back. */
const presentationCommands: Record<string, true> = {
  'agent-session-toggle-fold': true, 'agent-session-open-folds': true, 'agent-session-close-folds': true,
  'agent-session-next-prompt': true, 'agent-session-previous-prompt': true,
};
const listeners = new WeakMap<EdBuffer, Set<(state: EdAgentSessionState) => void>>();
const revisions = new WeakMap<EdBuffer, string>();
function state(b: EdBuffer): EdAgentSessionState {
  const value = b.meta?.locals?.agentState;
  if (!value || typeof value !== 'object') return signal('user-error', 'No agent session state in this buffer') as never;
  return value as EdAgentSessionState;
}
function onChange(b: EdBuffer, fn: (value: EdAgentSessionState) => void): () => void {
  const current = state(b);
  let list = listeners.get(b); if (!list) listeners.set(b, list = new Set());
  list.add(fn);
  try { fn(current); } catch (e) { list.delete(fn); throw e; }
  return () => { list!.delete(fn); };
}
function requireConnection() {
  if (H.localAgentSessions) return;
  if (!Ed.sync?.started)
    return signal('user-error', 'Configure agentHub in edit.json to use agent sessions');
  if (Ed.sync.state !== 'online') return signal('user-error', 'Agent sessions need the edwind connection; reconnect to continue.');
}
async function rpc(cmd: string, args: unknown[] = []): Promise<unknown> {
  if (Object.hasOwn(presentationCommands, cmd)) {
    const [id, pos] = args, b = id === undefined ? E.current : E.buffers.find(b => b.id === id);
    if (!b) return signal('user-error', 'Open the transcript buffer before calling its presentation commands');
    if (pos !== undefined && (typeof pos !== 'number' || !Number.isInteger(pos) || pos < 0 || pos > b.rope.length))
      return signal('user-error', 'Transcript position must be a zero-based buffer offset');
    await L.call(cmd, pos === undefined ? [b] : [b, pos + 1]);
    return { bufferId: b.id, point: b.pt, folds: (b.folds || []).map(f => ({ s: f.s, e: f.e })) };
  }
  requireConnection();
  if (H.localAgentSessions) {
    try { return await H.localAgentSessions.call(cmd, args); }
    catch (e) { return signal('user-error', e instanceof Error ? e.message : 'Agent hub operation failed'); }
  }
  const r = await Ed.sync.call({ cmd, args });
  if (r.error) {
    if (!steer && cmd === 'agent-prompt-send' && r.error.condition === 'bad_request')
      return signal('user-error', 'This edwind’s agent hub is read-only; prompt delivery needs steering enabled by the daemon administrator.');
    if ((cmd.startsWith('agent-prompt-') || cmd === 'agent-session-recall')
      && r.error.condition === 'bad_request' && r.error.report?.startsWith('unknown server command'))
      return signal('user-error', 'This edwind does not expose that prompt operation. Check its version and whether the agent draft store opened at startup.');
    return signal('user-error', r.error.report || r.error.condition);
  }
  return r.value;
}
async function show(id: string): Promise<EdBuffer> {
  const b = H.localAgentSessions ? await H.localAgentSessions.open(id) : (await Ed.sync.open(id))!;
  Ed.setWindowBuffer(b); E.current = b; Ed.scheduleRender(); return b;
}
async function open(sid: string, epoch?: number): Promise<EdBuffer> { return show(await rpc('agent-session-open', epoch === undefined ? [sid] : [sid, epoch]) as string); }
function row(): Row | undefined {
  const list = E.current.meta?.locals?.agentList as List | undefined, line = Ed.lineNoB(E.current, E.current.pt);
  return list?.rows.find(r => r.line === line);
}
function selected(): string {
  const r = row(), s = E.current.meta?.locals?.agentSession as { sid: string; observed?: boolean } | undefined;
  if (r?.observedId || s?.observed) return signal('user-error', 'Reported session is read-only and cannot be steered') as never;
  const sid = r?.sid || s?.sid;
  return sid || signal('user-error', 'No agent session here') as never;
}
function identity(sid = selected()): { sid: string; epoch: number } {
  // Prefer the selected view's displayed incarnation, not newer control-state metadata.
  for (const b of [E.current, ...E.buffers.filter(b => b !== E.current)]) {
    const session = b.meta?.locals?.agentSession as { sid: string; observed?: boolean; epoch?: number } | undefined, list = b.meta?.locals?.agentList as List | undefined;
    if (session?.sid === sid && !session.observed && typeof session.epoch === 'number') return { sid, epoch: session.epoch };
    const r = list?.rows.find(r => r.sid === sid);
    if (typeof r?.epoch === 'number') return { sid, epoch: r.epoch };
  }
  return signal('user-error', 'No displayed incarnation for this session; select it explicitly') as never;
}
async function refresh() {
  const s = E.current.meta?.locals?.agentSession as { sid: string } | undefined;
  return s ? open(s.sid) : show(await rpc('agent-sessions') as string);
}
Ed.agentSessions = { rpc, show, open, selected, identity, refresh, state, onChange };
CMD('agent-sessions', '', '', 'List hub-run and reported agent sessions, waiting first.', async () => { await show(await rpc('agent-sessions') as string); return false; });
CMD('agent-session-open', async () => {
  requireConnection();
  return [await Ed.readMini('Session: ', '', null)];
}, 'SID', 'Show the session journal in its transcript buffer.', async ([sid]: SchemeValue[]) => {
  const r = row(); await open(typeof sid === 'string' && sid ? sid : r?.sid || r?.observedId || selected()); return false;
});
CMD('agent-session-open-row', '', '', 'Open the session incarnation on this list row.', async () => { const r = row(); if (!r) signal('user-error', 'No session on this line'); await open((r!.sid || r!.observedId)!, r!.epoch); return false; });
CMD('agent-sessions-refresh', '', '', 'Refresh the session list or current transcript.', async () => { await refresh(); return false; });
CMD('agent-sessions-toggle-exited', '', '', 'Show all exited sessions, or only the latest five; callable through agentSessions.rpc without keys.', async () => {
  if (!E.current.meta?.locals?.agentList) return signal('user-error', 'No agent session list here');
  await show(await rpc('agent-sessions-toggle-exited') as string); return false;
});
CMD('agent-sessions-toggle-exited-row', '', '', 'Toggle exited sessions on the list group line.', async () => {
  const list = E.current.meta?.locals?.agentList as List | undefined;
  if (!list || list.exited.line !== Ed.lineNoB(E.current, E.current.pt)) return signal('user-error', 'No exited-session group on this line');
  await show(await rpc('agent-sessions-toggle-exited') as string); return false;
});
if (steer) {
CMD('agent-session-start', '', '', 'Start an agent on a configured host, in a directory.', async () => {
  const info = await rpc('agent-session-info') as { host: string; agents: { name: string }[]; hosts: { name: string; agents: { name: string }[] }[] };
  const offered = [{ name: info.host, agents: info.agents }, ...(info.hosts || [])].filter(h => h.agents?.length);
  if (!offered.length) return signal('user-error', 'The configured agent hub offers no agents on any host');
  const hosts = offered.map(h => h.name);
  const host = await Ed.readMini('Host: ', hosts[0], () => hosts, { require: true });
  const agents = offered.find(h => h.name === host)!.agents;
  const agent = await Ed.readMini('Agent: ', '', () => agents.map(a => a.name), { require: true });
  const cwd = await Ed.readMini('Agent directory (on ' + host + '): ', '', null);
  await show(await rpc('agent-session-start', [{ agent, host, cwd }]) as string); return false;
});
CMD('agent-session-cancel', '', '', 'Cancel the displayed session turn, without ending the session.', async () => { const shown = identity(); await rpc('agent-session-cancel', [shown.sid, { epoch: shown.epoch }]); return false; });
CMD('agent-session-remove', '', '', 'End and forget the selected hub session, after confirmation.', async () => {
  const shown = identity(); if (await Ed.readMini(`Remove ${shown.sid} (createdAt ${shown.epoch})? (yes/no) `, '', null) === 'yes') await rpc('agent-session-remove', [shown.sid, { epoch: shown.epoch }]); return false;
});
}
{
  const map = new Ed.Keymap(); L.set('agent-sessions-mode-map', map); Ed.modeParents.set('agent-sessions-mode', 'special-mode');
  E.aux.set('agent-sessions-mode:motion', map); E.aux.set('agent-sessions-mode:normal', map);
  for (const [key, cmd] of [['RET', 'agent-session-open-row'], ['TAB', 'agent-sessions-toggle-exited-row'], ['e', 'agent-sessions-toggle-exited'], ['r', 'agent-sessions-refresh'], ['g r', 'agent-sessions-refresh'], ['p', 'agent-prompt-compose'], ['q', 'quit-window']]) Ed.defineKey(map, Ed.kbd(key), intern(cmd));
  if (steer) for (const [key, cmd] of [['a', 'agent-session-start'], ['c', 'agent-session-cancel'], ['D', 'agent-session-remove'], ['!', 'agent-session-answer']]) Ed.defineKey(map, Ed.kbd(key), intern(cmd));
}
const prevMeta = H.bufferMeta;
H.bufferMeta = (b, locals, ver) => {
  if (prevMeta) prevMeta(b, locals, ver);
  if (locals.agentList || locals.agentSession) b.evilState = 'motion';
  if (locals.agentState) {
    const value = state(b), revision = JSON.stringify(value);
    if (revision !== revisions.get(b)) {
      revisions.set(b, revision);
      for (const fn of [...(listeners.get(b) || [])]) { try { fn(value); } catch (e) { Ed.reportError(e); } }
    }
  }
};
Ed.MODE_NAMES['agent-sessions-mode'] = 'Agent Sessions';
Ed.installAgentTranscript(steer); Ed.installAgentPrompts(steer);
};
