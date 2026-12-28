// An in-process hub session owner and prompt owner publishing into a frame, as native Edwin's adapter does, over the
// repository's mock hub on loopback. The prompt store is a Map, so a second fixture over the same store is a restart.
// Synthetic sessions only: no real hub, token, session or prompt.
import vm from 'node:vm';
import { freshFrame } from './frame-runtime.mts';
import type { FakeAgentHub } from './fake-agent-hub.mts';
import { AgentSessionOwner, installAgentSessionCommands } from '../server/agent-session-owner.mts';
import type { AgentHttp } from '../server/agent-session-owner.mts';
import { installAgentPrompts } from '../server/agent-prompt-owner.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types

const http: AgentHttp = {
  open(url, method, headers, body, { stream }) {
    const abort = new AbortController(), { 'content-length': _, ...sent } = headers;
    // The fixture never follows the registry stream; lists and replays are read on demand.
    if (stream) return { response: new Promise(() => {}), cancel() {} };
    const response = fetch(url, { method, headers: sent, body, signal: abort.signal }).then(r => {
      const reader = r.body!.getReader(), text = new TextDecoder();
      return { status: r.status, async next() { const { done, value } = await reader.read(); return done ? null : text.decode(value, { stream: true }); } };
    });
    return { response, cancel: () => abort.abort() };
  },
};

export async function promptFrame(mode: 'direct' | 'gen', fake: FakeAgentHub, store = new Map<string, string>(), steer = true) {
  let ids = 0;
  const ctx = freshFrame(mode), { Ed, L } = ctx as Runtime, E = Ed.E;
  Ed.boot({ host: (ctx as Runtime).EdHost });
  Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 40 }), draw() {} } });
  Ed.installAgentSessions(steer);
  const FrameError = vm.runInContext('Error', ctx), buffers = new Map<string, Runtime>(), kills = new Set<(id: string) => void>();
  const updateLocals = (id: string, locals: Record<string, unknown>) => {
    const b = buffers.get(id); if (!b) return;
    b.meta = { ...b.meta, locals }; Ed.hooks.bufferMeta?.(b, locals, b.ver);
  };
  const make = (id: string, name: string) => {
    const b = Ed.getBufferCreate(String(L.call('generate-new-buffer-name', [name]))); b.id = id; buffers.set(id, b); return b;
  };
  const owner = new AgentSessionOwner({
    config: { url: fake.url, tokenFile: '/unused', allowCleartext: true, steer },
    http, readCredential: () => fake.token, hash: (s: string) => s,
    onKill(fn) { kills.add(fn); return () => { kills.delete(fn); }; },
    locals: id => buffers.get(id)?.meta?.locals, updateLocals, notify() {},
    yieldTurn: () => new Promise(resolve => setTimeout(resolve, 0)), jobs: Ed.jobs,
    publish(view) {
      if (!view.valid()) throw new Error('Agent view was closed; reopen it');
      const id = 'name:' + view.name, b = buffers.get(id) ?? make(id, view.name);
      if (b.mode !== view.mode) Ed.switchMajorMode(b, view.mode);
      Ed.applyLineDiff(b, view.text, 'server'); b.modified = false; b.readOnly = true;
      updateLocals(id, view.locals);
    },
  });
  const commands = new Map<string, (args: unknown[], buf?: string) => unknown>(), calls: unknown[][] = [];
  installAgentSessionCommands(owner, (name, fn) => { commands.set(name, fn); }, () => { throw new Error('no files'); });
  const drafts = new Map<Runtime, { metadata(): Record<string, unknown>; save(text: string, receipt?: boolean): void }>();
  const prompts = installAgentPrompts({
    store: {
      entries: () => [...store.keys()], read: file => store.get(file),
      write: (file, data) => { store.set(file, data); }, writeReceipt: (file, data) => { store.set(file, data); },
    },
    define: (name, fn) => { commands.set(name, fn); }, remove: name => { commands.delete(name); },
    randomId: () => `d${++ids}${Math.random().toString(36).slice(2, 8)}`, hash: (s: string) => s, warn() {},
    hasDraft: id => buffers.has(id),
    openDraft(id, name, text, metadata, save) {
      if (buffers.has(id)) return;
      const b = make(id, name); b.text = text ?? ''; Ed.switchMajorMode(b, 'markdown-mode'); Ed.clearUndo(b); Ed.markSaved(b);
      drafts.set(b, { metadata, save }); updateLocals(id, { agentPrompt: metadata() });
    },
    async snapshot(id, commit) {
      const b = buffers.get(id);
      if (!b || b.readOnly) throw new Error('Agent prompt draft is not editable');
      const body = commit(b.text); Ed.markSaved(b); return body;
    },
    updateMeta(id) { const b = buffers.get(id), d = b && drafts.get(b); if (d) updateLocals(id, { agentPrompt: d.metadata() }); },
    validateUri(uri) { new URL(uri); },
    attachment(file, { embed, mimeType }) {
      if (embed) throw new Error('The fixture embeds no files');
      return { type: 'resource_link', uri: new URL(file, 'file:///').href, name: file.split('/').at(-1), mimeType };
    },
  }, owner, { steer, scope: fake.url });
  Ed.hooks.localAgentSessions = {
    async call(cmd: string, args: unknown[]) {
      calls.push([cmd, ...args]);
      const run = commands.get(cmd);
      try {
        if (!run) throw new Error('Agent hub command is unavailable for this configuration');
        return owner.clean(await run(args, String(E.current.id)));
      } catch (e) { throw new FrameError(owner.cleanDiagnostic((e as Error).message)); }
    },
    open(id: string) {
      const b = buffers.get(id) ?? E.buffers.find((b: Runtime) => String(b.id) === id);
      if (!b) throw new FrameError('Agent buffer was closed; reopen it');
      return b;
    },
    origin: () => null,
  };
  const killed = Ed.hooks.bufferKilled;
  Ed.hooks.bufferKilled = (b: Runtime) => {
    const id = String(b.id);
    if (buffers.get(id) === b) {
      const d = drafts.get(b); if (d) { d.save(b.text, true); drafts.delete(b); }
      buffers.delete(id); for (const fn of kills) fn(id);
    }
    killed?.(b);
  };
  const settle = async () => { for (let i = 0; i < 3; i++) { await Ed.whenIdle(); await new Promise(r => setTimeout(r, 0)); } };
  const stop = async () => { await prompts.stop(); owner.stop(); };
  return { Ed, L, E, Vc: (ctx as Runtime).Vc, owner, commands, calls, store, settle, stop, call: async (cmd: string, args: unknown[] = []): Promise<any> => commands.get(cmd)!(args) }; // any: wire results
}

/* Evaluate EXPR in a cooperative command, as a key binding would run it: its value, or its condition's report thrown. */
export function schemeRunner(Ed: Runtime, L: Runtime) {
  L.evalText(`(define test--thunk #f) (define test--out #f)
    (define-command (test--run) (interactive)
      (set! test--out (guard (e (#t (vector 'error (condition/report-string e)))) (vector 'ok (test--thunk)))) #f)
    (set-command-cooperative! 'test--run)`);
  return async (expr: string, settle: () => Promise<unknown> = () => Ed.whenIdle()) => {
    L.set('test--out', false); L.set('test--thunk', L.evalText(`(lambda () ${expr})`));
    Ed.feedKey('<cmd:test--run>', true);
    for (const start = Date.now(); L.get('test--out') === false && Date.now() - start < 10000;) { await settle(); await new Promise(r => setTimeout(r, 5)); }
    const out = L.get('test--out');
    if (out === false) throw new Error(`${expr} did not finish`);
    if (L.S.sym(out[0]).name === 'error') throw new Error(out[1]);
    return out[1];
  };
}
