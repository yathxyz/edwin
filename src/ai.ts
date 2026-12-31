/* AI for the editor: the backend registry, requests and their answers, and the previews a person approves.
   The editor owner runs the requests (server/ai.mts); what is sent and written is in scm/ai-chat.scm. */
(function () {
'use strict';
type AIBackend = EdAIBackend;
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E;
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
  modelsStale = true;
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

/* ---------- which text is an answer, for all windows ---------- */
/* What the model wrote has the text property ai-role. To the other windows of edwind on a buffer two anchors say so: one at the
   first character of a part and, if there are more, one at its last, which has END behind the name of the first. An anchor whose
   character was deleted goes on with the next one, behind all that is typed there. So the label of the first says which the last
   is, and when it is another one these two say nothing any more: a window that knows the part marks it again. */
const ROLE = 'ai-role', END = '-end';
const lastCharacter = (text: string) => [...text.slice(-2)].at(-1)!;
function takeRoles(b: EdBuffer) {
  const anchors = b.shared && b.meta?.anchors || [], parts: { s: number; e: number }[] = [];
  for (const first of anchors) {
    const [key, role, code] = (first.label ?? '').split(' '), last = anchors.find(a => a.id === first.id + END) ?? first;
    const at = b.rope.slice(last.pos, last.pos + 2).codePointAt(0);
    // A part that was deleted has both its anchors at one place.
    if (key !== ROLE || last !== first && last.pos <= first.pos || at !== Number(code)) continue;
    const end = last.pos + String.fromCodePoint(at).length;
    Ed.setTextProperty(b, first.pos, end, ROLE, intern(role), false);
    parts.push({ s: first.pos, e: end });
  }
  return parts;
}
D('%ai-take-roles', '', 'Mark in this window which text of this buffer is an answer that another window got.', () => { takeRoles(E.current); return false; });
D('%ai-share-roles', '', 'Tell the other windows of edwind on this buffer which text of it is an answer.', () => {
  const b = E.current;
  if (!b.shared) return false;
  const known = takeRoles(b);
  for (const { s, e, value } of b.textProperties?.get(ROLE) ?? []) {
    if (known.some(part => part.s <= s && part.e >= e)) continue;
    const id = 'ai-' + Math.random().toString(36).slice(2), add = (pos: number, label: string | null, name: string) => Ed.sync.anchorAdd(b, pos, label, name);
    const character = lastCharacter(b.rope.slice(s, e)), last = e - character.length;
    Promise.all([last > s && add(last, null, id + END), add(s, `${ROLE} ${value} ${character.codePointAt(0)}`, id)])
      .catch(problem => Ed.message(`Another window does not know yet that this is an answer: ${problem.message}`));
  }
  return false;
});

/* ---------- requests ---------- */
/* What the editor owner tells of a request: how it goes, or a tool that waits for an answer. */
type AiEvent = { ticket: number; kind: string; [field: string]: unknown };
type AiRequest = { ticket: number; procedure: SchemeProcedure; frame: EdFrame | null; queue: AiEvent[]; buffers: EdBuffer[];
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

/* What the buffer tools of R do, here where the buffers are. The owner checks the file and asks the person. */
function useBuffer(r: AiRequest, event: AiEvent): unknown {
  const { op, name, buffer, was, limit, ver, start, old, text } = event;
  const about = (b: EdBuffer) => ({ buffer: r.buffers.indexOf(b), name: b.name, id: b.shared ? String(b.id) : null, file: b.file, ver: b.ver });
  const open = r.buffers.filter(b => E.buffers.includes(b) && !b.fileFormat?.binary);
  if (op === 'list') return open.map(about);
  const b = open.find(b => op === 'change' ? b === r.buffers[Number(buffer)] : b.name === name), found = String(old ?? '');
  if (!b) return signal('user-error', 'That buffer is not one of those shared with this request');
  if (op === 'read') return { ...about(b), text: b.rope.slice(0, Number(limit)) };
  Ed.checkRO(b);
  if (op === 'find') {
    const at = found ? b.rope.indexOf(found) : b.pt;
    if (at < 0 || found && b.rope.indexOf(found, at + 1) >= 0) return signal('user-error', 'The old text must occur exactly once');
    return { ...about(b), start: at, line: b.rope.lineOf(at) + 1 };
  }
  const from = Number(start), to = from + found.length;
  const { id, file } = about(b), before = was as { id: unknown; file: unknown };
  if (id !== before.id || file !== before.file || b.ver !== ver || b.rope.slice(from, to) !== found) return signal('user-error', 'The buffer changed after the change was shown');
  const current = E.current;
  E.current = b;
  try { if (found !== text) Ed.undoTogether(b, event, () => Ed.replaceText(b, from, to, String(text))); }
  finally { E.current = current; }
}

/* Give R's procedure what has come, in order. One that fails ends its request, which it is then told as well.
   Why a request failed is said here, so that no procedure has to. */
function deliver(r: AiRequest) {
  for (let event = r.queue.shift(); event; event = r.queue.shift()) {
    if (event.kind === 'buffers') {
      let answer;
      try { answer = { value: useBuffer(r, event) }; } catch (e) { answer = { problem: Ed.errorText(e) }; }
      tellOwner({ t: 'ai-answer', ticket: r.ticket, id: event.id, answer }, r.frame);
      continue;
    }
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
  if (event.kind === 'models') { modelsStale = true; return Ed.scheduleRender(); } // edwind has another default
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
  modelsStale = true;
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
SETTINGS is an alist of any of backend, model, system, temperature, max-tokens, effort, stream (#f: the text of each round in one piece), confirm-tools (auto, the default: ask before a write or execute tool; #t: before every tool; #f: never) and resources (the buffers that the buffer tools may use, or their names).
TOOLS lists the names of tools made with ai-make-tool on the editor owner.
An event is an alist with a kind: start (backend model recipient), text (text), tool-call (id name arguments), tool-result (id name outcome text), usage (input output) of one round, and last, once, stop (reason message), where reason is done, length, cancelled or error. The message of an error is also shown in the echo area of this frame. PROCEDURE cannot wait; if it fails, the request ends. It is not called before ai-send returns.`,
([messages, settings, tools, procedure]: SchemeValue[]) => {
  const rows = L.arr(settings) as SchemePair[], resources = rows.find(row => row.car === intern('resources')), missing: string[] = [];
  const args = [fromScheme(messages), fromScheme(listOf(rows.filter(row => row !== resources))), fromScheme(tools)];
  const buffers = L.arr(resources?.cdr ?? NIL).flatMap(x => {
    const b = x instanceof Ed.Buffer ? x : Ed.getBuffer(str(x));
    if (!b) missing.push(str(x));
    return b ?? [];
  });
  const r: AiRequest = { ticket: ++tickets, procedure: L.toFn(procedure), frame: E.frame, queue: [], buffers };
  requests.set(r.ticket, r);
  const failed = (message: string) => onEvent({ ticket: r.ticket, kind: 'stop', reason: 'error', message });
  if (missing.length) failed(`There is no buffer named ${missing[0]}`);
  else if (JSON.stringify(args).length > EdOT.editWireBytes) failed('That is too much text for one AI request');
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
Ed.ai = { onEvent, tellOwner,
  disconnected() {
    for (const r of [...requests.values()]) cancel(r, 'error', 'The connection to edwind closed');
    modelsStale = true;
  },
  signedIn() { // the account of edwind
    for (const setting of ['ai-chat-backend', 'ai-chat-model']) Ed.setDefault(setting, false);
    modelsStale = true;
  } };

D('%ai-read-files', 'BACKEND MODEL FILES PROCEDURE', 'Read FILES for BACKEND, #f for the default one, on the editor owner and by its rules for files. Call PROCEDURE with #f, an alist from names to texts, and one of the backend and model that this settled; or with why one cannot be read.', ([backend, model, files, procedure]: SchemeValue[]) => {
  const names = L.arr(files).map(str), frame = E.frame;
  const tell = (...answer: SchemeValue[]) => {
    const run = () => L.apply(L.toFn(procedure), answer);
    Ed.deferCommand(() => { Ed.runTimer(() => {
      if (frame && E.frames.includes(frame)) return Ed.withFrame(frame, run);
      if (frame) answer = ['The window closed before anything was sent', false, false];
      run();
    }); });
  };
  askOwner('ai-files', [backend, model, names]).then(answer => {
    const { texts, ...settled } = answer as { backend: string; model: string; texts: string[] };
    tell(false, listOf(names.map((name, i) => L.cons(name, texts[i]))), listOf(Object.entries(settled).map(([key, value]) => L.cons(intern(key), value))));
  }, e => tell(Ed.errorText(e), false, false));
  return false;
});
/* What ai-models gave last, and whether that may have changed since. */
let knownModels: SchemeValue = false, modelsStale = true;
for (const setting of ['ai-chat-backend', 'ai-chat-model']) Ed.localize(setting).changed = () => { modelsStale = true; };
async function askModels(): Promise<SchemeValue> {
  modelsStale = false;
  return knownModels = listOf((await askOwner('ai-models') as { [field: string]: SchemeValue; models: string[] }[]).map(row =>
    listOf(Object.entries(row).map(([key, value]) => L.cons(intern(key), key === 'models' ? listOf(row.models) : value)))));
}
Ed.blockingEditorPrimitive('ai-models', '', 'What can be asked now: a list of alists, each with the name of a backend, its models, model, the one it takes when a request names none, and default: the model of a request that names neither, #f where that is not this backend.', askModels);
D('ai-known-models', '', 'What ai-models gave last, for what is drawn and cannot wait: #f before the first. When that may have changed, as after a request or a sign-in, it is asked for again, and the screen is drawn when the answer has come.', () => {
  if (modelsStale) {
    modelsStale = false;
    void Promise.resolve().then(askModels).then(() => Ed.scheduleRender(), () => { modelsStale = true; }); // no owner to ask now
  }
  return knownModels;
});
Ed.blockingEditorPrimitive('ai-tools', '', 'The tools a request can offer: a list of alists with name and tier, symbols, and description.', async () =>
  listOf((await askOwner('ai-tools') as { name: string; description: string; tier: string }[]).map(({ name, description, tier }) =>
    listOf([L.cons(intern('name'), intern(name)), L.cons(intern('tier'), intern(tier)), L.cons(intern('description'), description)]))));
D('%ai-cancel-login', '', 'Cancel a sign-in that waits. #f when none does.', () => Ed.hooks.cancelPiLogin?.() ?? false);

/* ---------- questions about tools ---------- */
const waiting = (frame: EdFrame | null, ticket?: SchemeValue) =>
  [...requests.values()].find(r => r.question && r.frame === frame && (L.absent(ticket) || r.ticket === Number(ticket)));
function announce(frame: EdFrame | null) {
  const r = waiting(frame);
  if (r && (!frame || E.frames.includes(frame))) Ed.withFrame(frame, () => Ed.message(`The model wants to use ${r.question!.name}: C-c a, then y`));
  Ed.scheduleRender();
}
/* What is typed at PROMPT under TEXT, which C-v and M-v scroll. */
async function readReview(prompt: string, text: string, name?: string, cancel?: EdPromptCancel) {
  const preview = Ed.aiRewritePreview(text, name, !!name);
  try { return (await Ed.readMini(prompt, '', null, { cancel, onKey: preview.key })).trim().toLowerCase(); }
  finally { preview.close(); }
}
Ed.blockingEditorPrimitive('%ai-review', 'PROMPT TEXT', 'Show TEXT as a diff while PROMPT is answered. Return the answer in lower case.', ([prompt, text]) => readReview(str(prompt), str(text)));
D('%ai-rewrite-diff', 'NAME OLD NEW LINE', 'The change of OLD to NEW in LINE of the buffer NAME, for %ai-review.', ([name, old, proposed, line]: SchemeValue[]) =>
  Ed.aiRewriteDiff(str(name), str(old), str(proposed), Number(line)));
D('%ai-asks', '&optional TICKET', 'The ticket of a request of this frame, or just TICKET, when a tool of it waits for an answer, else #f.', ([ticket]: SchemeValue[]) =>
  waiting(E.frame, ticket)?.ticket ?? false);
Ed.blockingEditorPrimitive('%ai-review-tool', 'TICKET', 'Show what the model of TICKET wants to do with a tool and read the answer: yes, no, or all: yes to this and every further tool of the same request.', async ([ticket]) => {
  const r = waiting(E.frame, ticket), question = r?.question;
  if (!r || !question) return false;
  const answer = await readReview('Run this tool? (yes, no, or all for this whole request; C-v/M-v scroll) ', question.preview, '*AI Tool Review*', question.cancel);
  if (question.cancel.cancelled) return false;
  r.question = undefined;
  tellOwner({ t: 'ai-answer', ticket: r.ticket, id: question.id, answer: answer === 'yes' || answer === 'all' ? answer : 'no' }, r.frame);
  announce(r.frame);
  return false;
});

/* ---------- review ---------- */
/* One contiguous, exact replacement, in words. */
Ed.aiRewriteDiff = (name, old, proposed, line) => {
  const visible = (s: string) => s.replace(/[\\\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    c => c === '\\' ? '\\\\' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const lines = (prefix: string, text: string) => prefix + visible(text).replace(/\n(?=[\s\S])/g, `\n${prefix}`) + (text.endsWith('\n') ? '' : '\n');
  const ends = Number(proposed.endsWith('\n')) - Number(old.endsWith('\n'));
  return `${visible(name).replace(/\n/g, '\\n')}, line ${line}\n\n`
    + (old ? `This text${proposed ? '' : ' goes away'}:\n${lines('- ', old)}` : '')
    + (proposed ? `${old ? '\nbecomes' : 'This text is added'}:\n${lines('+ ', proposed)}` : '')
    + (ends > 0 ? '\nA line end is added after it.\n' : ends < 0 ? '\nThe line end after it goes away.\n' : '');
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
