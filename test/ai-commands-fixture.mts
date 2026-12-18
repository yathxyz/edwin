// A frame image with the browser's model transport stood in by a loopback-free fake fetch, and the editor owner of
// plain chats stood in by a fake Ed.hooks.localAi, as native Edwin installs it. Synthetic backends, keys and chats
// only: no request leaves the process, and no real key, chat or token is read.
import vm from 'node:vm';
import { createRequire } from 'node:module';

const { createHost, coreSource, FILES } = createRequire(import.meta.url)('../src/host-node.cts');
type Core = any; // any: Edwin's core (src) is outside this program's types

export type Post = { url: string; body: Core; headers: Headers };
/* The model's answer for a POST: by default a whole OpenAI chat completion saying "fixture answer". */
export type Reply = (post: Post) => Response | Promise<Response>;
export const answer = (content = 'fixture answer') => Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });

export function pageFrame(mode: 'direct' | 'gen', reply: Reply = () => answer()) {
  const posts: Post[] = [];
  const fetch = async (url: string, opts: RequestInit) => {
    if (opts?.method === 'HEAD') return new Response();
    const post = { url, body: JSON.parse(String(opts.body)), headers: new Headers(opts.headers) };
    posts.push(post);
    const aborted = new Promise<never>((_, reject) => opts.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
    return Promise.race([reply(post), aborted]);
  };
  const ctx = vm.createContext({ console, performance, queueMicrotask, setTimeout, clearTimeout, TextEncoder, TextDecoder,
    AbortController, Response, Headers, URL, fetch, SCHEME_MODE: mode, EdHost: createHost({ workers: false }) });
  for (const name of FILES) {
    const { text, filename } = coreSource(name);
    vm.runInContext(text, ctx, { filename });
  }
  const { Ed, L } = ctx as Core, E = Ed.E;
  Ed.boot({ host: (ctx as Core).EdHost });
  Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 40 }), draw() {} } });
  const settle = async () => { for (let i = 0; i < 3; i++) { await Ed.whenIdle(); await new Promise(r => setTimeout(r, 0)); } };
  const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k, true, undefined, true); await settle(); };
  const type = async (s: string) => { for (const ch of s) Ed.feedKey(ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch, true, undefined, true); await settle(); };
  const prompt = () => String((E.frame ?? E.implicit).prompt ?? E.mini?.prompt ?? '');
  const until = async (p: () => unknown, what: string) => {
    for (let i = 0; i < 400; i++) { if (p()) return; await settle(); await new Promise(r => setTimeout(r, 5)); }
    throw new Error(`expected ${what}; prompt ${prompt()}; echo ${E.echo}`);
  };
  /* Register an OpenAI-compatible backend NAME with MODELS at a fixture URL, and select it with a plain preset. */
  const backend = (name: string, models = ['fixture']) => {
    L.evalText(`(gptel-make-openai "${name}" :url "https://fixture.invalid/${name}" :key 'store :models '(${models.map(m => JSON.stringify(m)).join(' ')}))`);
    L.evalText(`(gptel-make-preset '${name} :backend "${name}")`);
    L.set('gptel-backend', name); L.set('gptel-preset', L.intern(name)); L.set('gptel-model', false);
  };
  return { Ed, E, L, AI: (ctx as Core).EdAI, posts, settle, keys, type, prompt, until, backend };
}

/* The owner's chats: ai-chat-new-view, -view-list, -reopen-view, -export-markdown and -import-pi-view, answered at once
   (or after GATE), each view a read-only buffer. */
export function fakeChats(Ed: Core, gate?: () => Promise<void>) {
  const calls: unknown[][] = [], views = new Map<string, Core>();
  let serial = 0;
  const view = (label: string) => {
    const id = `name:*AI Chat ${++serial}: ${label}*`, b = Ed.getBufferCreate(id.slice(5));
    b.text = `AI chat — ${label}\n`; b.readOnly = true; views.set(id, b);
    return id;
  };
  const answers: Record<string, (args: Core[]) => unknown> = {
    'ai-chat-new-view': ([label]) => view(String(label)),
    'ai-chat-view-list': () => [...views.keys()].reverse(),
    'ai-chat-reopen-view': ([id]) => { if (!views.has(id)) throw new Error('No such AI chat'); return id; },
    'ai-chat-export-markdown': ([id]) => {
      const b = views.get(id);
      if (!b || !Ed.E.buffers.includes(b)) throw new Error('Open an AI chat view before exporting it');
      return `# AI chat — export of ${String(id).slice(5)}\n`;
    },
    'ai-chat-import-pi-view': ([name]) => { if (name !== 'archive') throw new Error('No saved pi session named that'); return view(`pi ${name}`); },
  };
  Ed.hooks.localAi = {
    async call(cmd: string, args: Core[]) {
      calls.push([cmd, ...args]);
      await gate?.();
      try { return { value: answers[cmd](args) }; } catch (e) { return { error: { report: (e as Error).message } }; }
    },
    buffer: (id: string) => views.get(id) ?? null,
    cancel() {}, fileBuffer: () => false,
    run() { throw new Error('No server commands in this fixture'); },
  };
  return { calls, views, view };
}
