/* AI for the editor: the backend registry, requests and their answers, the text of a conversation in a buffer, and
   the previews a person approves. The editor owner runs the requests (server/ai.mts); the commands are in scm/microagent-commands.scm. */
(function () {
'use strict';
type AIBackend = EdAIBackend;
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, EC = globalThis.EvilCore;
const { intern, signal, listOf, NIL, Sym, D } = L;
const cur = () => E.current;
const str = (x: SchemeValue): string => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };
const strOf = (x: SchemeValue) => x instanceof Sym ? x.name : typeof x === 'string' ? x : null;

L.defvar('ai-chat-backend', false, 'Name of the backend an AI chat uses (see ai-backends).');
L.defvar('ai-chat-model', false, 'Model of ai-chat-backend, or #f for the first one it lists.');
/* Read on the editor owner. Here too, because an attached frame evaluates the same init.scm. */
L.defvar('ai-tool-round-limit', 20, 'How many times in one request a model may ask for tools.');
L.defvar('ai-chat-pre-tool-call-functions', NIL, 'Procedures (name arguments tier), run before a tool. #f lets the call be, an alist replaces its arguments and (deny "reason") refuses it. They run on the editor owner.');
L.defvar('ai-chat-post-tool-call-functions', NIL, 'Procedures (name arguments outcome text), run after a tool, also a denied one. A string replaces what the model reads. They run on the editor owner.');
L.defvar('ai-transport-before-hook', NIL, 'Procedures (recipient direction envelope), run on the editor owner before each send and each answer. The envelope has counts, no text. (deny reason) stops a send, as does an error.');
L.defvar('ai-transport-after-hook', NIL, 'Procedures (recipient direction envelope outcome), run on the editor owner after each send and each answer. What they return is ignored.');
L.defvar('ai-inline-controller', false, 'Default inline completion controller, or #f to disable requests.');
L.defvar('ai-completion-suppress-hook', NIL, 'Suppress an inline request before gathering text. Each hook gets the point snapshot and manual or automatic.');
L.defvar('ai-completion-accept-hook', NIL, 'Veto an inline insertion with (deny reason). Each hook gets the point snapshot, item, exact slice and all, line or word.');

/* ---------- backend data and registry, shared with edwind ---------- */
const httpDefaults = Object.freeze({
  'openai-chat': Object.freeze({ base: 'https://api.openai.com', path: '/v1/chat/completions' }),
  anthropic: Object.freeze({ base: 'https://api.anthropic.com', path: '/v1/messages' }),
});
function checkEndpoint(endpoint: string, allowQuery = false) {
  // URL normalizes inputs such as `https:host`, backslashes and embedded newlines. Validate the input
  // as well as the parsed userinfo so no displayed spelling can conceal where a key would be sent.
  const fail = () => signal('user-error', 'AI endpoint must be an absolute HTTP(S) URL without credentials, whitespace or fragment');
  const match = /^(https?):\/\/(\[[a-f\d:]+\]|[a-z\d.-]+)(?::(\d+))?(?=\/|\?|$)/i.exec(endpoint);
  const query = endpoint.indexOf('?');
  if (!match || match[2].endsWith('.') || /[\\#\s\p{Cc}\p{Cf}\p{Cs}]/u.test(endpoint) || query !== -1 && !allowQuery) return fail();
  const pathname = endpoint.slice(match[0].length, query === -1 ? undefined : query) || '/';
  if (!/^(?:[a-z\d._~!$&'()*+,;=:@/-]|%[a-f\d]{2})+$/i.test(pathname) ||
      pathname.split('/').some(part => /^(\.|%2e){1,2}$/i.test(part))) return fail();
  const hostname = match[2].toLowerCase();
  const secretQueryKey = (name: string) => /^(?:key|apikey|xapikey|token|accesstoken|refreshtoken|bearertoken|secret|clientsecret|credentials?|auth|authorization|password|passwd|sig|signature|xamz.+|xgoog.+)$/.test(name.toLowerCase().replace(/[^a-z]/g, ''));
  if (typeof URL === 'function') {
    let url: URL;
    try { url = new URL(endpoint); } catch { return fail(); }
    if (url.username || url.password || url.hostname !== hostname || url.pathname !== pathname) return fail();
    for (const name of url.searchParams.keys()) if (secretQueryKey(name)) return fail();
    return;
  }
  // The native V8 host has no Web URL or fetch API. Validate the canonical ASCII endpoint
  // syntax for registration without depending on browser globals.
  if (query !== -1) {
    try {
      for (const part of endpoint.slice(query + 1).split('&'))
        if (secretQueryKey(decodeURIComponent(part.split('=', 1)[0]))) return fail();
    } catch { return fail(); }
  }
  if (hostname.startsWith('[')) {
    const halves = hostname.slice(1, -1).split('::');
    const groups = halves.flatMap(part => part ? part.split(':') : []);
    if (halves.length > 2 || (halves.length === 1 ? groups.length !== 8 : groups.length >= 8)
        || groups.some(group => !/^[a-f\d]{1,4}$/.test(group))) return fail();
  } else {
    const labels = hostname.split('.');
    if (labels.some(label => !/^[a-z\d](?:[a-z\d-]*[a-z\d])?$/.test(label))) return fail();
    if (/^(?:\d+|0x[a-f\d]*)$/.test(labels[labels.length - 1]) &&
        (labels.length !== 4 || labels.some(label => !/^(0|[1-9]\d{0,2})$/.test(label) || Number(label) > 255))) return fail();
  }
  if (match[3] !== undefined && Number(match[3]) > 65535) return fail();
}
function endpointFor(adapter: EdAIHttpAdapter, base: string = httpDefaults[adapter].base) {
  checkEndpoint(base);
  return base.replace(/\/+$/, '') + httpDefaults[adapter].path;
}
class Backend<A extends string, C> implements EdAIBackend<A, C> {
  declare readonly name: string;
  declare readonly adapter: A;
  declare readonly endpoint: string;
  declare readonly model: string | false;
  declare readonly credential: C;
  declare readonly fileRules: unknown;
  declare readonly models: readonly string[];
  declare readonly tiers: Readonly<Record<string, string>>;
  constructor(name: string, adapter: A, endpoint: string, model: string | false, credential: C,
      fileRules: unknown, models?: readonly string[], tiers: Record<string, string> = {}) {
    if (!name) signal('user-error', 'An AI backend needs a name');
    checkEndpoint(endpoint, true);
    this.name = name; this.adapter = adapter; this.endpoint = endpoint;
    this.model = model; this.credential = credential; this.fileRules = fileRules;
    this.models = Object.freeze(models ? [...models] : model === false ? [] : [model]);
    this.tiers = Object.freeze(Object.assign(Object.create(null), tiers));
    Object.freeze(this);
  }
  __print() { return `#<ai-backend ${this.name}>`; }
  toString() { return this.__print(); }
  toJSON() { return this.__print(); }
}
const backends = new Map<string, AIBackend>();
const ownerOnly = () => signal('user-error', 'There is no editor for AI in this view, so it takes no backend');
let backendHost: EdAIBackendHost = { credential: ownerOnly, bind: ownerOnly, usable: () => false };
function register<B extends AIBackend>(backend: B): B {
  backendHost.bind(backend);
  backends.set(backend.name, backend);
  return backend;
}
globalThis.EdAIBackends = {
  entries: backends, endpointFor, register,
  create: (...args) => new Backend(...args),
  is: (value): value is AIBackend => value instanceof Backend,
  useHost: host => { backends.clear(); backendHost = host; },
};
D<SchemeProcedure>('ai-make-backend', 'name adapter . options',
  'Register your own endpoint and return NAME, for ai-chat-backend. A name replaces its previous endpoint. ADAPTER is openai-chat, anthropic or llama-infill. OPTIONS are :url, :key (a (credential NAME), or left out for a local server), :models (a list; the first is the default) and :file-rules (which files the tools and inline completion may show it). A URL that ends at the host or at /v1 gets the adapter\'s path.',
  ([name, adapter, ...options]: SchemeValue[]) => {
    const fail = (why: string) => signal('user-error', 'ai-make-backend: ' + why), kind = strOf(adapter);
    if (kind !== 'openai-chat' && kind !== 'anthropic' && kind !== 'llama-infill') return fail('the adapter is openai-chat, anthropic or llama-infill');
    const given: Record<string, SchemeValue> = { ':url': '', ':key': false, ':models': NIL, ':file-rules': NIL };
    for (let i = 0; i < options.length; i += 2) {
      const key = strOf(options[i]) ?? '';
      if (!Object.hasOwn(given, key) || i + 1 === options.length) return fail('expected :url, :key, :models and :file-rules, each with a value');
      given[key] = options[i + 1];
    }
    const url = str(given[':url']), base = url.replace(/\/(?:v1\/?)?$/, '');
    const models = L.isList(given[':models']) ? L.arr(given[':models']).map(m => strOf(m) ?? '') : [''];
    if (models.includes('') || !models.length && kind !== 'llama-infill') return fail(':models is a list of model names');
    if (!L.isList(given[':file-rules'])) return fail(':file-rules is a list of rules');
    const endpoint = kind !== 'llama-infill' && (base !== url || /^https?:\/\/[^/]+$/i.test(url)) ? endpointFor(kind, base) : url;
    return register(new Backend(str(name), kind, endpoint, models[0] ?? '', backendHost.credential(given[':key']), given[':file-rules'], models)).name;
  }).where = 'server';
D('ai-backend-info', 'name', 'What is known of the backend NAME as an alist, with no transport options or secret bytes. usable says whether it can be asked now.', ([name]: SchemeValue[]) => {
  const b = backends.get(strOf(name) ?? '');
  if (!b) return signal('user-error', 'ai-backend-info: no such backend (ai-backends lists them)');
  return listOf([
    L.cons(intern('name'), b.name), L.cons(intern('adapter'), intern(b.adapter)), L.cons(intern('endpoint'), b.endpoint),
    L.cons(intern('model'), b.model), L.cons(intern('credential'), b.credential as SchemeValue), L.cons(intern('file-rules'), b.fileRules as SchemeValue),
    L.cons(intern('models'), listOf([...b.models])), L.cons(intern('tiers'), listOf(Object.entries(b.tiers).map(([k, v]) => L.cons(intern(k), v)))),
    L.cons(intern('usable'), backendHost.usable(b)),
  ]);
});
D('ai-backends', '', 'Names of the registered chat backends.', () => listOf([...backends.values()].filter(b => b.adapter in httpDefaults).map(b => b.name)));

/* ---------- requests ---------- */
/* What the editor owner tells of a request: how it goes, or a tool that waits for an answer. */
type AiEvent = { ticket: number; kind: string; [field: string]: unknown };
type AiRequest = { ticket: number; procedure: SchemeProcedure; frame: EdFrame | null; queue: AiEvent[];
  question?: { id: unknown; name: string; preview: string; cancel: EdPromptCancel } };
const requests = new Map<number, AiRequest>();
let tickets = 0;
const localAi = () => Ed.sync?.started ? undefined : Ed.hooks.localAi;
async function askOwner(cmd: string, args: unknown[] = []): Promise<unknown> {
  const local = localAi();
  if (!local && !Ed.sync?.started) return signal('user-error', 'There is no editor for AI in this view. Open it in Edwin or an attached frame.');
  const result = await (local ? local.call(cmd, args) : Ed.sync.call({ cmd, args, buf: null, ctx: {} }));
  return result.error ? signal('user-error', result.error.report) : result.value;
}
/* Tell the owner of FRAME something that has no answer. */
function tellOwner(message: { t: string; [field: string]: unknown }, frame: EdFrame | null) {
  const local = localAi();
  if (!local) Ed.sync?.tell(message);
  else if (frame) local.tell(message, frame);
}
function fromScheme(value: SchemeValue): unknown {
  if (value instanceof Sym) return value.name;
  if (typeof value === 'bigint') return Number(value);
  if (!L.isList(value)) return typeof value === 'object' || typeof value === 'function' ? signal('wrong-type-argument', 'ai-send: expected plain data, got', value) : value;
  const items: SchemeValue[] = L.arr(value);
  return items.length && items.every(x => x instanceof L.Pair && x.car instanceof Sym)
    ? Object.fromEntries((items as SchemePair[]).map(x => [(x.car as SchemeSym).name, fromScheme(x.cdr)])) : items.map(fromScheme);
}
const symbols = ['kind', 'reason', 'outcome', 'name'];
const eventAlist = ({ ticket, t, ...fields }: AiEvent) => listOf(Object.entries(fields).map(([key, value]) =>
  L.cons(intern(key), symbols.includes(key) ? intern(String(value)) : (value ?? false) as SchemeValue)));

/* Give R's procedure what has come, in order. One that fails ends its request, which it is then told as well.
   Why a request failed is said here, so that no procedure has to. */
function deliver(r: AiRequest) {
  for (let event = r.queue.shift(); event; event = r.queue.shift()) {
    try { L.apply(r.procedure, [eventAlist(event)]); }
    catch (e) {
      const message = Ed.errorText(e);
      if (event.kind === 'stop') Ed.message(message);
      else {
        r.queue = [];
        if (requests.has(r.ticket)) cancel(r, 'error', message);
        else r.queue.push({ ticket: r.ticket, kind: 'stop', reason: 'error', message });
      }
    }
    if (event.kind === 'stop' && event.reason === 'error') {
      Ed.message(String(event.message));
      if (E.mini) E.miniFlash = ` [${event.message}]`; // a prompt covers the echo area
      Ed.scheduleRender();
    }
  }
}
function queue(r: AiRequest, event: AiEvent) {
  r.queue.push(event);
  const tell = () => { const run = () => deliver(r); if (r.frame && E.frames.includes(r.frame)) Ed.withFrame(r.frame, run); else run(); };
  if (E.mini) Ed.runCallback(tell); else Ed.deferCommand(() => { Ed.runTimer(tell); });
}
function onEvent(event: AiEvent) {
  const r = requests.get(event.ticket);
  if (!r) return;
  if (event.kind === 'ask') {
    r.question = { id: event.id, name: String(event.name), preview: String(event.preview), cancel: { cancelled: false, onCancel: null } };
    return announce(r.frame);
  }
  if (event.kind === 'stop') forget(r);
  queue(r, event);
}
function forget(r: AiRequest) {
  requests.delete(r.ticket);
  if (!r.question) return;
  r.question.cancel.cancelled = true;
  r.question.cancel.onCancel?.();
}
/* End R here and at the owner. Whatever the owner still says of it is not heard. */
function cancel(r: AiRequest, reason = 'cancelled', message?: string) {
  tellOwner({ t: 'ai-cancel', ticket: r.ticket }, r.frame);
  onEvent({ ticket: r.ticket, kind: 'stop', reason, message });
}
D('ai-send', 'MESSAGES SETTINGS TOOLS PROCEDURE', `Send MESSAGES to a model and call PROCEDURE with each event of the answer, in this frame and in order, while the model writes. Return a ticket for ai-cancel at once.
MESSAGES is a list of alists: role (user or assistant), text and, for an assistant that used tools, calls: a list of alists with id, name, arguments (JSON text), outcome (ok, denied or error) and result.
SETTINGS is an alist of any of backend, model, system, temperature, max-tokens, effort, stream (#f: the text of each round in one piece), confirm-tools (auto, the default: ask before a write or execute tool; #t: before every tool; #f: never) and resources (names of the buffers that the buffer tools may use).
TOOLS lists the names of tools made with ai-make-tool on the editor owner.
An event is an alist with a kind: start (backend model recipient), text (text), tool-call (id name arguments), tool-result (id name outcome text), usage (input output) of one round, and last, once, stop (reason message), where reason is done, length, cancelled or error. The message of an error is also shown in the echo area of this frame. PROCEDURE cannot wait; if it fails, the request ends. It is not called before ai-send returns.`,
([messages, settings, tools, procedure]: SchemeValue[]) => {
  const args = [fromScheme(messages), { ...fromScheme(settings) as object }, fromScheme(tools)];
  const r: AiRequest = { ticket: ++tickets, procedure: L.toFn(procedure), frame: E.frame, queue: [] };
  requests.set(r.ticket, r);
  const failed = (message: string) => onEvent({ ticket: r.ticket, kind: 'stop', reason: 'error', message });
  if (JSON.stringify(args).length > EdOT.editWireBytes) failed('That is too much text for one AI request');
  else askOwner('ai-send', [r.ticket, ...args]).catch(e => failed(Ed.errorText(e)));
  return r.ticket;
});
D('ai-cancel', 'TICKET', 'End the request of TICKET. Its procedure is told so by a stop event. #f when it was over already.', ([ticket]: SchemeValue[]) => {
  const r = requests.get(Number(ticket));
  if (r) cancel(r);
  return !!r;
});
Ed.onFrameEvent(({ type, frame }) => {
  if (type === 'blur' && frame && !E.frames.includes(frame)) for (const r of [...requests.values()]) if (r.frame === frame) cancel(r);
});
Ed.ai = { onEvent, tellOwner, disconnected() { for (const r of [...requests.values()]) cancel(r, 'error', 'The connection to edwind closed'); } };

/* ---------- questions about tools ---------- */
const waiting = (frame: EdFrame | null) => [...requests.values()].find(r => r.question && r.frame === frame);
function announce(frame: EdFrame | null) {
  const r = waiting(frame);
  if (r && (!frame || E.frames.includes(frame))) Ed.withFrame(frame, () => Ed.message(`The model wants to use ${r.question!.name}: M-x ai-review-tool`));
  Ed.scheduleRender();
}
/* What is typed at PROMPT under TEXT, which C-v and M-v scroll. */
async function readReview(prompt: string, text: string, name?: string, cancel?: EdPromptCancel) {
  const preview = Ed.aiRewritePreview(text, name, !!name);
  try { return (await Ed.readMini(prompt, '', null, { cancel, onKey: preview.key })).trim().toLowerCase(); }
  finally { preview.close(); }
}
Ed.blockingEditorPrimitive('%ai-review', 'PROMPT TEXT', 'Show TEXT as a diff while PROMPT is answered. Return the answer in lower case.', ([prompt, text]) => readReview(str(prompt), str(text)));
D('%ai-rewrite-diff', 'NAME OLD NEW POSITION', 'The change of OLD to NEW at POSITION of the buffer NAME, for %ai-review.', ([name, old, proposed, position]: SchemeValue[]) =>
  Ed.aiRewriteDiff(str(name), str(old), str(proposed), L.S.int(position) - 1));
L.CMD('ai-review-tool', '', '', 'Read what the model wants to do with a tool and answer yes, no, or all: yes to this and every further tool of the same request.', async () => {
  const r = waiting(E.frame), question = r?.question;
  if (!r || !question) return signal('user-error', 'No AI tool waits for an answer in this frame');
  const answer = await readReview('Run this tool? (yes, no, or all for this whole request; C-v/M-v scroll) ', question.preview, '*AI Tool Review*', question.cancel);
  if (question.cancel.cancelled) return false;
  r.question = undefined;
  tellOwner({ t: 'ai-answer', ticket: r.ticket, id: question.id, answer: answer === 'yes' || answer === 'all' ? answer : 'no' }, r.frame);
  announce(r.frame);
  return false;
});

/* ---------- Markdown chat notes ---------- */
function nextFence(line: string, open: string | null) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return open;
  const [, run, info] = match;
  if (open) return run.startsWith(open) && !info.trim() ? null : open;
  return run[0] !== '`' || !info.includes('`') ? run : null;
}
function openFence(text: string) {
  let fence: string | null = null;
  for (const line of text.split('\n')) fence = nextFence(line, fence);
  return fence || '';
}
D('%ai-note-close-fence', 'text', 'The closing fence for the unmatched Markdown fence in TEXT, or an empty string.', ([text]: SchemeValue[]) =>
  openFence(str(text)));
const priorLine = Ed.hooks.modeLine;
Ed.hooks.modeLine = b => {
  if (b.mode !== 'microagent-mode') return priorLine?.(b);
  const info = Ed.localValue(b, 'microagent--info') || 'Choose a model';
  const usage = Ed.localValue(b, 'microagent--usage');
  return [b.name, String(info) + (usage ? ' · ' + usage : '')];
};
D('%microagent-cancel-login', '', 'Cancel a pending sign-in.', () => Ed.hooks.cancelPiLogin?.() ?? false);
D('%microagent-refresh', '', 'Show the editor owner’s model and the preset of this session.', () => {
  const b = cur().mode === 'microagent-mode' ? cur() : Ed.getBuffer('*Microagent*');
  if (b?.mode === 'microagent-mode') void askOwner('microagent-info').then(info => {
    if (Ed.bufferLive(b) && b.mode === 'microagent-mode') {
      Ed.setLocal(b, 'microagent--info', info ? `${info} · ${L.get('microagent-preset') || 'plain'}` : 'C-c a · Connect provider');
      Ed.scheduleRender();
    }
  }).catch(e => Ed.message(Ed.errorText(e)));
  return false;
});

// A topic is opt-in. Markdown supplies the heading levels (including its
// fence/front-matter rules). Keep each ancestor's own text, skipping siblings.
function chatTopic(b: EdBuffer, text: string, from: number, end: number) {
  const path: { level: number; start: number; end: number; settings?: SchemeValue }[] = [];
  let pos = from, belowHeading = -1, seenTopic = false, last: typeof path[number] | undefined;
  const replies = b.textProperties?.get('ai-role');
  for (const raw of text.split('\n')) {
    if (pos >= end) break;
    const start = pos;
    pos += raw.length + 1;
    if (replies?.some(s => s.s <= start - 1 && start - 1 < s.e && s.value === intern('assistant'))) continue;
    const level = raw.startsWith('#') && Markdown.headingLevel(b, start - 1);
    if (level) {
      if (last) last.end = start;
      while (path.length && path.at(-1)!.level >= level) path.pop();
      last = { level, start, end };
      path.push(last);
      belowHeading = pos;
    } else if (last && raw.startsWith('<!-- ai:topic') && start === belowHeading) {
      const match = /^<!-- ai:topic((?: [a-z-]+="[^"<>]*")*) -->\s*$/.exec(raw);
      if (!match) return signal('user-error', 'Invalid Markdown topic settings');
      seenTopic = true;
      last.start = pos;
      last.settings = chatAttributes('user', match[1]);
    }
  }
  if (!seenTopic) return null;
  const i = path.findLastIndex(h => h.settings !== undefined);
  // A sibling outside a closed topic starts afresh.
  return path.slice(i < 0 ? -1 : i);
}

function chatAttributes(kind: string, attributes: string) {
  const allowed = kind === 'user' ? ['preset', 'temperature', 'max-tokens', 'tools']
    : kind === 'call' ? ['id', 'name'] : kind === 'result' ? ['id', 'outcome'] : [];
  const attrs = new Map<string, string>();
  for (const [, key, value] of attributes.matchAll(/ ([a-z-]+)="([^"]*)"/g)) {
    if (!allowed.includes(key) || !value || attrs.has(key)) return signal('user-error', 'microagent: invalid ' + kind + ' attribute: ' + key);
    attrs.set(key, value);
  }
  return listOf([...attrs].map(([k, v]) => L.cons(intern(k), v)));
}
/* A narrow convention, not a second Markdown renderer. Only whole lines at column
   zero are structural. Positions are Scheme buffer positions, including when narrowed. */
function microagentRegions(text: string, base: number, point: number) {
  const regions: SchemeValue[][] = [];
  let active: { kind: string; start: number; attrs: SchemeValue } | undefined;
  let fence: string | null = null, comment = false, front = false, pos = base, through = 0;
  const fail = (why: string): never => signal('user-error', 'microagent: ' + why);
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd(), start = pos;
    pos += raw.length + 1;
    if (through && start > point && !active) break;
    // A reply can quote the control syntax without activating it on the next send.
    if (cur().textProperties?.get('ai-role')?.some(p => p.s <= start - 1 && start - 1 < p.e && p.value === intern('assistant'))) continue;
    if (start === base && line === '---') { front = true; continue; }
    if (front) { if (line === '---' || line === '...') front = false; continue; }
    if (comment) { comment = !line.includes('-->'); continue; }
    const previous = fence;
    fence = nextFence(line, fence);
    if (active && (active.kind === 'call' || active.kind === 'result')) {
      if (!previous && line !== '```json') return fail('expected a JSON fence at position ' + start);
      if (!fence) {
        regions.push([intern(active.kind), active.start, pos - 1, pos - 1, active.attrs]);
        active = undefined;
      }
      continue;
    }
    if (previous || fence) continue;
    if (!line.startsWith('<!-- ai:')) {
      comment = /^ {0,3}<!--/.test(line) && !line.includes('-->');
      continue;
    }
    if (line.startsWith('<!-- ai:topic ')) continue;
    const tag = /^<!-- ai:(user|context|assistant|call|result|end)((?: [a-z-]+="[^"<>]*")*) -->$/.exec(line);
    if (!tag) return fail('invalid marker at position ' + start);
    const [, kind, attributes] = tag;
    if (kind === 'end') {
      if (!active || attributes) return fail('unexpected end at position ' + start);
      const end = start + raw.length;
      regions.push([intern(active.kind), active.start, Math.max(active.start, start - 1), end, active.attrs]);
      if (active.kind === 'user') {
        through = regions.length;
        if (point <= end) return regions;
      }
      active = undefined;
      continue;
    }
    if (active) fail('missing <!-- ai:end --> before position ' + start);
    active = { kind, start: pos, attrs: chatAttributes(kind, attributes) };
  }
  if (!active && !regions.length) return null;
  if (active || !through) fail('place point in a complete <!-- ai:user --> … <!-- ai:end --> prompt');
  return regions.slice(0, through);
}
// Normal mode rests ON a character. Other callers already pass a gap.
function microagentRange(b: EdBuffer) {
  const visual = E.evil && EC.stateOf(b) === 'visual';
  if (visual) return EC.visualBounds(b);
  if (b.markActive && b.mark !== null && b.mark !== b.pt) return [Math.min(b.pt, b.mark), Math.max(b.pt, b.mark)];
  const end = E.evil && EC.stateOf(b) === 'normal' && b.rope.charCodeAt(b.pt) !== 10
    ? Math.min(b.restriction?.e ?? b.rope.length, EC.graphemeEdge(b, b.pt, true)) : b.pt;
  return [end, end];
}
D('%ai-send-range', '', 'Return the selected region or insertion gap as zero-based offsets.', () => microagentRange(cur()));

D('%ai-note-regions', 'from to point mark', 'Return #(format blocks) with one-based buffer spans. An active selection takes precedence over all history.', ([lo, hi, pt, mark]: SchemeValue[]) => {
  const b = cur(), from = L.S.int(lo), to = L.S.int(hi), point = L.S.int(pt);
  const selected = typeof mark === 'number' && mark !== point;
  const start = selected ? Math.min(mark, point) : from, end = selected ? Math.max(mark, point) : point;
  if (start < from || end > to) return signal('user-error', 'Selection outside the accessible buffer');
  if (selected) {
    if (!b.rope.slice(start - 1, end - 1).trim()) return signal('user-error', 'Empty selection');
    return [intern('plain'), listOf([[intern('user'), start, end, end, NIL]])];
  }
  const text = Markdown.isMarkdown(b) ? b.rope.slice(from - 1, to - 1) : '';
  const topic = text.includes('<!-- ai:topic') && chatTopic(b, text, from, point);
  const ranges = topic || [{ start: from, end }];
  const marked: SchemeValue[][] = [];
  if (text.includes('<!-- ai:')) {
    for (const range of ranges) {
      const part = topic ? b.rope.slice(range.start - 1, range.end - 1) : text;
      const blocks = microagentRegions(part, range.start, point);
      if (blocks) marked.push(...blocks);
    }
    if (marked.length) {
      // More specific per-turn attributes win over heading defaults.
      const last = marked.at(-1)!;
      if (topic && topic[0].settings) last[4] = listOf([...L.arr(last[4]), ...L.arr(topic[0].settings)]);
      return [intern('markdown'), listOf(marked)];
    }
  }
  const spans: SchemeValue[][] = [];
  const add = (role: string, a: number, z: number) => {
    if (z > a && b.rope.slice(a - 1, z - 1).trim()) spans.push([intern(role), a, z, z, NIL]);
  };
  for (const {start, end} of ranges) {
    let at = start;
    for (const span of b.textProperties?.get('ai-role') ?? []) {
      if (span.s >= end - 1) break;
      if (span.e < start || span.value !== intern('assistant')) continue;
      add('user', at, span.s + 1);
      add('assistant', Math.max(start, span.s + 1), Math.min(end, span.e + 1));
      at = span.e + 1;
    }
    add('user', at, end);
  }
  if (topic && spans.length) spans.at(-1)![4] = topic[0].settings ?? NIL;
  if (spans.at(-1)?.[0] !== intern('user')) return signal('user-error', 'Type a prompt after the reply or select text to send');
  return [intern('plain'), listOf(spans)];
});
D('%ai-note-answer', 'text', 'Quote reserved markers in generated text and close incomplete code fences.', ([value]: SchemeValue[]) => {
  let fence: string | null = null;
  const text = str(value).replace(/^.*$/gm, line => {
    const previous = fence;
    fence = nextFence(line, fence);
    if (previous || fence) return line;
    return line.replace(/^( {0,3})<!--/, '$1\\<!--');
  });
  return fence ? text + '\n' + fence : text;
});

D('%ai-tool-fence', 'TEXT', 'TEXT as a JSON string in a fence, as a chat note keeps the result of a tool.', ([text]: SchemeValue[]) =>
  '```json\n' + JSON.stringify(str(text)) + '\n```');
D('%ai-read-tool-fence', 'FENCE STRING?', 'The JSON text in FENCE or, when STRING? and it is a string, that string.', ([value, string]: SchemeValue[]) => {
  const match = /^```json\n([^]*)\n```$/.exec(str(value).trim());
  try {
    const json: unknown = JSON.parse(match![1]);
    return string && typeof json === 'string' ? json : match![1];
  } catch { return signal('user-error', 'microagent: expected a fenced JSON value'); }
});

/* ---------- review ---------- */
/* One contiguous, exact replacement. */
Ed.aiRewriteDiff = (name, old, proposed, offset) => {
  const visible = (s: string) => s.replace(/[\\\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    c => c === '\\' ? '\\\\' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const lines = (prefix: string, text: string) => text ? prefix + visible(text).replace(/\n(?=[\s\S])/g, `\n${prefix}`)
    + (text.endsWith('\n') ? '' : '\n\\ No newline at end of selection\n') : '';
  return `--- Original: ${visible(name).replace(/\n/g, '\\n')}\n+++ Proposed\n@@ offset ${offset + 1} @@\n${lines('- ', old)}${lines('+ ', proposed)}`;
};
Ed.aiRewritePreview = (patch, name, review) => {
  const buffer = new Ed.Buffer(name ?? '*AI Rewrite Preview*');
  const visible = review ? patch.replace(/(?!\n)[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, ch => {
    const cp = ch.codePointAt(0)!;
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
  }) : patch;
  buffer.rope = new globalThis.Rope(visible);
  buffer.readOnly = true; buffer.mode = name ? 'special-mode' : 'diff-mode';
  const view = new Ed.Window(buffer), frame = E.frame ?? E.implicit, previous = frame.preview ?? null;
  // Display-only hard wraps make every continuation reachable with PgDn, even if a single logical
  // line spans several screens. Neither the approved proposal nor the rewrite diff is altered.
  if (review) {
    let cols = 0, starts = [0];
    view.previewLayout = width => {
      const nextCols = Math.max(1, Math.floor(width));
      if (nextCols === cols) return;
      cols = nextCols;
      const anchor = starts[buffer.rope.lineOf(view.start) - 1] ?? 0;
      let used = 0, offset = 0, begin = 0, index = 0;
      const lines: string[] = [], offsets = [0];
      for (const ch of visible) {
        if (ch === '\n') {
          lines.push(visible.slice(begin, offset));
          begin = ++offset; used = 0; offsets.push(begin);
          continue;
        }
        const w = Ed.display.charWidth(ch.codePointAt(0)!);
        if (used && used + w > cols) {
          lines.push(visible.slice(begin, offset));
          begin = offset; used = 0; offsets.push(begin);
        }
        used += w; offset += ch.length;
      }
      lines.push(visible.slice(begin));
      while (index + 1 < offsets.length && offsets[index + 1] <= anchor) index++;
      starts = offsets;
      buffer.rope = new globalThis.Rope(lines.join('\n'));
      view._lcache = view._mcache = null;
      view.pt = view.start = buffer.rope.lineStart(index + 1);
    };
  }
  const positions = Ed.windowList().map(w => [w, w.buffer, w.start, w._hs] as const);
  Ed.setWindowPreview(view);
  return {
    key(k: string) {
      if (k !== '<next>' && k !== '<prior>' && k !== 'C-v' && k !== 'M-v') return false;
      const line = buffer.rope.lineOf(view.start), step = Math.max(1, view.lastLine - line);
      view.pt = view.start = buffer.rope.lineStart(line + (k === '<next>' || k === 'C-v' ? step : -step));
      Ed.scheduleRender();
      return true;
    },
    close() {
      if (frame.preview !== view) return;
      Ed.withFrame(frame, () => Ed.setWindowPreview(previous));
      for (const [w, b, start, hs] of positions) if (w.buffer === b) { w.start = start; w._hs = hs; }
    },
  };
};
/* The key is read with the echo area showing only asterisks; a paste is accepted as a whole. */
async function readSecret(prompt: string) {
  let s = '';
  /* Like read-passwd, keep the key out of keyboard macros, the . register and the repeat record:
     everything nextKey records while it is typed is dropped again. */
  const recs = [E.macro && E.macro.keys, E.ins && E.ins.keys, E.dotCand && E.dotCand.keys].filter(Array.isArray).map((a): [string[], number] => [a, a.length]);
  const asked = Ed.askKeys(), as = asked instanceof Promise ? await asked : asked;
  let shown: string | null = null;
  const hide = () => { if (shown !== null && E.prompt === shown) E.prompt = null; shown = null; };
  try {
    for (;;) {
      shown = E.prompt = prompt + '*'.repeat(s.length);
      const k = await Ed.nextKey({ as, hide });
      if (k === 'C-g' || k === 'ESC') Ed.quietQuit();
      if (k === 'RET') return s;
      if (k === 'DEL' || k === 'C-h') { s = s.slice(0, -1); continue; }
      if (k === '<cmd:system-clipboard-yank>' || (k === 'C-y' && E.frame?.backend?.clipboard)) {
        s += await Ed.display.readClipboard('clipboard') ?? '';
        continue;
      }
      if (k === '<cmd:clipboard-yank>' || k === 'C-y') { s += E.pasteText || ''; continue; }
      const ch = Ed.keyChar(k);
      if (ch && ch !== '\n' && ch !== '\t') s += ch;
    }
  } finally { hide(); for (const [a, n] of recs) if (a.length > n) a.length = n; }
}
Ed.readSecret = readSecret;
})();
