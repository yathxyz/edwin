// Drafts and delivery ledger shared by attached edwind and the native editor.
import { AgentRefusal, mayDispatch, notOwner } from './agent-session-owner.mts';
import type { AgentBackend, AgentCaller } from './agent-session-owner.mts';

export interface AgentPromptBlock { type: string; [key: string]: unknown }
export interface AgentPromptHost {
  store: {
    entries(): string[];
    read(file: string): string | undefined; // Only absence returns undefined.
    write(file: string, data: string): void;
    writeReceipt(file: string, data: string): void; // Must survive a crash before dispatch.
  };
  define(name: string, fn: (args: unknown[], buf?: string, caller?: AgentCaller) => Promise<unknown>): void;
  remove(name: string): void;
  randomId(): string;
  hash(text: string): string;
  warn(report: string): void;
  hasDraft(id: string): boolean;
  // Undefined text adopts a live/restored buffer. Reopening a live owned buffer is idempotent.
  openDraft(id: string, name: string, text: string | undefined, metadata: () => Record<string, unknown>, save: (text: string, receipt?: boolean) => void, owner?: string): void;
  // Flush pending edits and enforce read-only on user saves, then commit that text in the same continuation.
  snapshot(id: string, commit: (text: string) => string, stopping?: boolean): Promise<string>;
  updateMeta(id: string): void;
  attachment(file: string, options: { embed: boolean; mimeType: string }, requestBodyLimit: number): AgentPromptBlock;
  validateUri(uri: string): void;
}

type Block = AgentPromptBlock;
interface Target { sid: string; epoch: number | null }
type PromptContent = { blocks: Block[] } | { text: string };
type PromptBody = PromptContent & { epoch: number; submissionId: string };
interface Intent { sid: string; body: PromptBody }
interface Delivery {
  key: string; scope: string; targets: Target[]; acknowledged: Target[]; possiblySent: Target[]; intents: Intent[];
}
// The owner is the writer that created the draft; a draft without one predates ownership and is shared.
interface Draft extends Delivery { blocks: Block[]; baseText: string; name?: string; owner?: string }
interface Preview { draft: string; targets: Target[]; possiblySent: Target[]; pending?: Target[]; blocks: Block[] }
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v); // any: extensible ACP JSON
function fail(message: string): never { throw new Error(message); }
const messageOf = (e: unknown): string => object(e) && typeof e.message === 'string' ? e.message : String(e);
const text = (v: unknown, what: string): string => typeof v === 'string' && v.length ? v : fail(`${what} must be a nonempty string`);
const identifier = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 64 && !/[^A-Za-z0-9_-]/.test(v);
const sidOf = (v: unknown): string => identifier(v) ? v : fail('Not an ACP session id');
const epochOf = (v: unknown): number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : fail('A captured session incarnation (epoch) is required');
const targetKey = (t: Target): string => `${t.sid}/${t.epoch}`;
const same = (a: Target, b: Target) => a.sid === b.sid && a.epoch === b.epoch;
const intentFor = (d: Delivery, target: Target) => d.intents.find(i => i.sid === target.sid && i.body.epoch === target.epoch);
const pendingState = (d: Delivery) => d.intents.length ? { pending: d.intents.map(i => ({ sid: i.sid, epoch: i.body.epoch })) } : undefined;
function requireUnsent(d: Delivery, target: Target) {
  if (d.acknowledged.some(t => same(t, target))) fail(`This prompt was already acknowledged by ${target.sid} (${target.epoch}); it will not be sent again`);
  if (d.possiblySent.some(t => same(t, target))) fail(`This prompt was possibly sent to ${target.sid} (${target.epoch}); check the session before sending a new prompt`);
}
const uncertain = (d: Delivery) => d.possiblySent.length ? ` Possibly sent to: ${d.possiblySent.map(targetKey).join(', ')}; these destinations will not be retried.` : '';
function targetsOf(v: unknown, retained = false): Target[] {
  if (!Array.isArray(v)) fail('Targets must be an array of {sid, epoch} destinations');
  const targets = (v as unknown[]).map(t => {
    if (retained && typeof t === 'string') return { sid: sidOf(t), epoch: null };
    if (!object(t)) return fail('Each destination needs its captured session id and epoch');
    return { sid: sidOf(t.sid), epoch: retained && t.epoch === null ? null : epochOf(t.epoch) };
  });
  return [...new Map(targets.map(t => [targetKey(t), t])).values()];
}
function validBlocks(v: unknown): v is Block[] {
  return Array.isArray(v) && v.every(b => object(b) && typeof b.type === 'string');
}
function blocksOf(v: unknown): Block[] {
  return validBlocks(v) ? v : fail('Blocks must be ACP content blocks');
}
function intentsOf(v: unknown, targets: Target[]): Intent[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return fail('Invalid persisted prompt intents');
  const seen = new Set<string>();
  return v.map(i => {
    if (!object(i) || !object(i.body)) return fail('Invalid persisted prompt intent');
    const { body } = i, sid = sidOf(i.sid), epoch = epochOf(body.epoch), key = targetKey({ sid, epoch });
    if (!identifier(body.submissionId) || seen.has(key) || !targets.some(t => same(t, { sid, epoch })) || Object.keys(body).length !== 3)
      return fail('Invalid persisted prompt intent');
    if (Object.hasOwn(body, 'blocks') ? !validBlocks(body.blocks) : typeof body.text !== 'string' || !body.text)
      return fail('Invalid persisted prompt body');
    seen.add(key);
    // Keep the parsed wire body as-is: retries must not pick up draft edits or rearrange fields.
    return { sid, body: body as PromptBody };
  });
}
const promptText = (blocks: Block[]) => blocks.filter(b => b.type === 'text').map(b => typeof b.text === 'string' ? b.text : '').join('\n\n');
const empty = (blocks: Block[]) => !blocks.length || blocks.every(b => b.type === 'text' && !b.text);
const keyOf = (v: unknown): string => {
  const s = text(v, 'Draft'), m = /^(?:name:)?\*Agent Prompt: ([a-zA-Z0-9_-]+)\*$/.exec(s);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]+$/.test(s)) return s;
  return fail('Not an agent prompt draft');
};
const nameOf = (d: Draft) => `*Agent Prompt: ${d.key}*`;
const idOf = (d: Draft) => `name:${nameOf(d)}`;
const namedFile = 'named.json';

export function installAgentPrompts(host: AgentPromptHost, backend: AgentBackend, options: { steer: boolean; requireIdempotency: boolean; scope: string }): { stop(): Promise<void> } {
  const { store } = host, scope = host.hash(options.scope);
  const drafts = new Map<string, Draft>(), sending = new Set<string>();
  function privateFree(data: string): string {
    if (backend.clean(data) !== data) fail('Prompt delivery contains private agent data');
    return data;
  }
  const persist = <T extends Delivery>(d: T) => store.writeReceipt(`${d.key}.json`, privateFree(JSON.stringify(d)) + '\n');
  const read = (file: string): string => store.read(file) ?? fail('Prompt store file is missing');
  function fresh(key: string, targets: Target[]): Delivery {
    return { key, scope, targets, acknowledged: [], possiblySent: [], intents: [] };
  }
  function retained(key: string, v: Record<string, unknown>, draft: boolean): Delivery {
    if (v.key !== key || (v.scope !== undefined && v.scope !== scope)) fail('Prompt delivery does not belong to this agent hub');
    const targets = targetsOf(v.targets, draft), intents = intentsOf(v.intents, targets);
    const acknowledged = targetsOf(v.acknowledged === undefined && draft ? [] : v.acknowledged);
    const possiblySent = targetsOf(v.possiblySent === undefined && draft ? [] : v.possiblySent);
    const all = [...targets, ...acknowledged, ...possiblySent];
    if (new Set(all.map(targetKey)).size !== all.length || (v.scope === undefined && intents.length)) fail('Invalid persisted prompt delivery record');
    // An unscoped legacy destination imported into native cannot bind itself to the current hub.
    return { key, scope, targets: draft && v.scope === undefined && options.requireIdempotency ? targetsOf(targets.map(t => t.sid), true) : targets, acknowledged, possiblySent, intents };
  }
  function random() {
    const id = host.randomId();
    return identifier(id) ? id : fail('Cannot generate an agent prompt identifier');
  }
  const mine = (d: Draft, caller?: AgentCaller) => !caller || d.owner === undefined || d.owner === caller.writer;
  function draft(v: unknown, caller?: AgentCaller): Draft {
    const d = drafts.get(keyOf(v)) ?? fail('No such agent prompt draft');
    if (!mine(d, caller)) throw notOwner();
    return d;
  }
  function writable(key: string) { if (sending.has(key)) fail('This prompt is being sent'); }
  function metadata(d: Draft) {
    return backend.clean({ id: idOf(d), targets: d.targets, possiblySent: d.possiblySent, ...pendingState(d), name: d.name || null, resources: d.blocks.reduce((n, b) => n + Number(b.type !== 'text'), 0) });
  }
  function save(d: Draft, body: string, receipt = false): string {
    const clean = backend.clean(body);
    store.write(`${d.key}.md`, clean);
    if (receipt) persist(d);
    return clean;
  }
  function open(d: Draft, adopt = false): string {
    const id = idOf(d), live = host.hasDraft(id);
    if (live && !adopt) return id;
    const body = live ? undefined : backend.clean(read(`${d.key}.md`));
    host.openDraft(id, nameOf(d), body, () => metadata(d), (s, receipt) => { save(d, s, receipt); }, d.owner);
    return id;
  }
  function update(d: Draft) { host.updateMeta(open(d)); }
  async function snapshot(d: Draft): Promise<Preview> {
    const id = open(d), body = await host.snapshot(id, s => save(d, s));
    let blocks = d.blocks;
    // Recalled blocks are immutable until the editable text actually changes. Resource order stays intact.
    if (body !== d.baseText) {
      let placed = false;
      blocks = blocks.flatMap(b => b.type !== 'text' ? [b] : placed ? [] : (placed = true, [{ type: 'text', text: body }]));
      if (!placed && body) blocks.unshift({ type: 'text', text: body });
    }
    return { draft: id, targets: d.targets, possiblySent: d.possiblySent, ...pendingState(d), blocks };
  }
  async function create(value: unknown, caller?: AgentCaller): Promise<string> {
    const a = object(value) ? value : {}, targets = targetsOf(a.targets ?? (a.sid ? [{ sid: a.sid, epoch: a.epoch }] : []));
    for (const target of targets) backend.own(target.sid, caller);
    for (const target of targets) await backend.requireSession(target.sid, epochOf(target.epoch));
    const blocks = backend.clean(a.blocks === undefined ? [{ type: 'text', text: typeof a.text === 'string' ? a.text : '' }] : blocksOf(a.blocks));
    const key = random();
    if (key === 'named' || key.startsWith('direct-') || drafts.has(key) || store.read(`${key}.json`) !== undefined) fail('Cannot allocate a unique agent prompt draft');
    const d: Draft = { ...fresh(key, targets), blocks, baseText: backend.clean(promptText(blocks)), ...caller && { owner: caller.writer } };
    save(d, d.baseText, true); drafts.set(key, d);
    return open(d);
  }
  const entries = store.entries();
  for (const file of entries) {
    if (!/^[A-Za-z0-9_-]+\.json$/.test(file) || file === namedFile || file.startsWith('direct-')) continue;
    try {
      const v: unknown = JSON.parse(read(file));
      if (!object(v) || typeof v.baseText !== 'string') fail('Invalid persisted agent prompt');
      const d: Draft = { ...retained(file.slice(0, -5), v, true), blocks: backend.clean(blocksOf(v.blocks)), baseText: backend.clean(v.baseText) };
      if (typeof v.name === 'string') d.name = backend.cleanDiagnostic(v.name);
      if (typeof v.owner === 'string') d.owner = v.owner;
      open(d, true); drafts.set(d.key, d);
    } catch { host.warn('Skipped unreadable or foreign retained draft'); }
  }
  const commands: string[] = [], active = new Set<Promise<unknown>>();
  let stopping: Promise<void> | undefined;
  function command(name: string, fn: (args: unknown[], buf: string | undefined, caller?: AgentCaller) => unknown) {
    commands.push(name);
    host.define(name, async (args, buf, caller) => {
      if (stopping) fail('Agent prompts are stopping');
      const job = (async () => fn(args, buf, caller))();
      active.add(job);
      try { return backend.clean(await job); }
      catch (e) { if (e instanceof AgentRefusal) throw e; return fail(backend.cleanDiagnostic(messageOf(e))); }
      finally { active.delete(job); }
    });
  }
  const selected = (args: unknown[], buf?: string, caller?: AgentCaller) => draft(args[0] ?? buf, caller);
  command('agent-prompt-create', ([a], _, caller) => create(a, caller));
  command('agent-prompt-drafts', (_, __, caller) => [...drafts.values()].filter(d => mine(d, caller)).map(d => ({ id: idOf(d), targets: d.targets, possiblySent: d.possiblySent, ...pendingState(d), name: d.name || null })));
  command('agent-prompt-open', ([id], _, caller) => open(draft(id, caller)));
  command('agent-prompt-preview', (args, buf, caller) => snapshot(selected(args, buf, caller)));
  command('agent-prompt-abandon', async (args, buf, caller) => { const d = selected(args, buf, caller); await snapshot(d); persist(d); return idOf(d); });
  command('agent-prompt-targets', async ([id, targets], _, caller) => {
    const d = draft(id, caller); if (targets === undefined) return d.targets; writable(d.key);
    const next = targetsOf(targets);
    for (const target of next) backend.own(target.sid, caller);
    for (const target of next) {
      requireUnsent(d, target);
      // A receipt can still be resolved for a replaced incarnation; do not require it to be live just to retain it.
      if (!intentFor(d, target)) await backend.requireSession(target.sid, epochOf(target.epoch));
    }
    writable(d.key);
    for (const target of next) requireUnsent(d, target);
    if (d.intents.some(i => !next.some(t => t.sid === i.sid && t.epoch === i.body.epoch))) fail('An unresolved prompt delivery must be recovered before removing its destination');
    persist({ ...d, targets: next }); d.targets = next; update(d); return next;
  });

  async function idempotent(required: boolean): Promise<boolean> {
    const info = await backend.request('GET', 'info');
    if (!object(info)) fail('Invalid agent hub information; prompt delivery was not attempted');
    const supported = info.promptDelivery === 'idempotency-key-v1';
    if (!supported && required) fail('The agent hub must support idempotency-key-v1 to deliver or recover prompts');
    return supported;
  }
  async function checkDestination(sid: string, epoch: number, content: PromptContent) {
    if ('blocks' in content) {
      const session = await backend.requireSession(sid, epoch);
      const caps = session.promptCapabilities ?? session.acp?.promptCapabilities ?? session.session?.promptCapabilities ?? session.info?.promptCapabilities;
      if (object(caps)) for (const b of content.blocks) {
        const capability = b.type === 'resource' ? 'embeddedContext' : b.type === 'image' ? 'image' : b.type === 'audio' ? 'audio' : null;
        if (capability && caps[capability] !== true) fail(`${sid} does not support ${capability} prompt blocks`);
      }
    }
    await backend.requireSession(sid, epoch);
  }
  function acknowledge(d: Delivery, target: Target, targets: Target[], possiblySent: Target[], intents: Intent[], recoverable: boolean) {
    const acknowledged = [...d.acknowledged, target];
    try { persist({ ...d, targets, acknowledged, possiblySent, intents }); }
    catch (e) {
      const hint = recoverable ? 'On restart this destination must be recovered by its hub receipt' : 'On restart this destination may be marked possibly sent; it will not be retried';
      fail(`Prompt acknowledged by ${target.sid}, but durable send receipt failed: ${messageOf(e)}. ${hint}`);
    } finally { Object.assign(d, { targets, acknowledged, possiblySent, intents }); }
  }
  async function deliverIdempotent(d: Delivery, target: Target, content: PromptContent, caller?: AgentCaller) {
    const { sid } = target, epoch = epochOf(target.epoch), existing = intentFor(d, target);
    const intent = existing ?? { sid, body: { epoch, ...content, submissionId: random() } };
    const acknowledgeIntent = () => acknowledge(d, target, d.targets.filter(t => !same(t, target)), d.possiblySent, d.intents.filter(i => i !== intent), true);
    if (existing) {
      // A transport failure, HTTP error (including 404), or malformed receipt is not a negative receipt.
      const receipt = await backend.request('GET', `sessions/${sid}/epochs/${epoch}/prompt_receipts/${existing.body.submissionId}`);
      if (!object(receipt) || typeof receipt.accepted !== 'boolean') fail('The hub did not return an explicit prompt receipt');
      if (receipt.accepted) {
        acknowledgeIntent();
        return { accepted: true };
      }
    }
    await checkDestination(sid, epoch, intent.body);
    const reply = await backend.request('POST', `sessions/${sid}/prompt`, intent.body, () => {
      mayDispatch(caller);
      if (!existing) {
        const intents = [...d.intents, intent];
        persist({ ...d, intents }); d.intents = intents;
      } else privateFree(JSON.stringify(intent.body));
    });
    // No HTTP failure clears a capable intent: a previous POST with the same ID could still be racing.
    acknowledgeIntent();
    return reply;
  }
  async function deliverLegacy(d: Delivery, target: Target, content: PromptContent, caller?: AgentCaller) {
    const { sid } = target, epoch = epochOf(target.epoch), remaining = d.targets, earlier = d.possiblySent;
    await checkDestination(sid, epoch, content);
    let awaitingReply = false;
    try {
      const reply = await backend.request('POST', `sessions/${sid}/prompt`, { epoch, ...content }, () => {
        mayDispatch(caller);
        const targets = remaining.filter(t => t !== target), possiblySent = [...earlier, target];
        persist({ ...d, targets, possiblySent }); d.targets = targets; d.possiblySent = possiblySent;
        awaitingReply = true;
      });
      awaitingReply = false;
      acknowledge(d, target, d.targets, earlier, d.intents, false);
      return reply;
    } catch (e) {
      // Only a definite client-error refusal (e.g. busy) releases a legacy durable intent.
      if (awaitingReply && object(e) && e.status >= 400 && e.status < 500 && e.status !== 408) {
        try { persist({ ...d, targets: remaining, possiblySent: earlier }); d.targets = remaining; d.possiblySent = earlier; }
        catch (err) { fail(`${messageOf(e)}. Could not record refusal: ${messageOf(err)}`); }
      }
      throw e;
    }
  }
  function deliver(d: Delivery, target: Target, content: PromptContent, supported: boolean, caller?: AgentCaller) {
    if (target.epoch === null) fail(`${target.sid} has an unbound legacy destination; explicitly retarget this draft before sending`);
    requireUnsent(d, target);
    backend.own(target.sid, caller);
    return supported ? deliverIdempotent(d, target, content, caller) : deliverLegacy(d, target, content, caller);
  }
  if (options.steer) {
    command('agent-prompt-send', async (args, buf, caller) => {
      const d = selected(args, buf, caller); mayDispatch(caller); writable(d.key); sending.add(d.key);
      try {
        const p = await snapshot(d), sent: string[] = [];
        if (!p.targets.length) fail(`This draft has no remaining destinations.${uncertain(d)}`);
        if (!d.intents.length && empty(p.blocks)) fail('This prompt is empty');
        const supported = await idempotent(options.requireIdempotency || d.intents.length > 0);
        const blocks = backend.clean(p.blocks);
        // Resolve existing receipts before trying untouched destinations, even after a retarget reordered the list.
        const targets = d.intents.length ? [...p.targets.filter(t => intentFor(d, t)), ...p.targets.filter(t => !intentFor(d, t))] : p.targets;
        try {
          for (const target of targets) {
            try {
              if (!intentFor(d, target) && empty(blocks)) fail('This prompt is empty');
              await deliver(d, target, { blocks }, supported, caller);
            } finally {
              if (d.acknowledged.includes(target)) sent.push(target.sid);
              update(d);
            }
          }
        } catch (e) {
          fail(`${messageOf(e)}. Sent: ${sent.join(', ') || 'none'}; retained for retry: ${d.targets.map(t => t.sid).join(', ') || 'none'}.${uncertain(d)}`);
        }
        return { sent, remaining: d.targets, possiblySent: d.possiblySent, draft: idOf(d) };
      } finally { sending.delete(d.key); }
    });
    command('agent-session-prompt', async ([sid, input], _, caller) => {
      backend.own(sid, caller); mayDispatch(caller);
      if (!object(input) || !identifier(input.submissionId)) return fail('A retained submissionId (1–64 letters, digits, underscores or hyphens) is required');
      const target = { sid: sidOf(sid), epoch: epochOf(input.epoch) }, key = `direct-${input.submissionId}`;
      const body = input.text === undefined ? undefined : text(input.text, 'Prompt text');
      const digest = body === undefined ? undefined : host.hash(JSON.stringify([target.sid, target.epoch, body]));
      writable(key); sending.add(key);
      try {
        // Read receipts on demand: only an absent record can start a fresh submission.
        const raw = store.read(`${key}.json`);
        let d: Delivery & { digest: string }, existing: Intent | undefined;
        if (raw !== undefined) {
          const prior: unknown = JSON.parse(raw);
          if (!object(prior) || typeof prior.digest !== 'string' || (digest !== undefined && prior.digest !== digest))
            return fail('The submissionId does not match the recorded prompt and destination');
          d = { ...retained(key, prior, false), digest: prior.digest };
          const all = [...d.targets, ...d.acknowledged, ...d.possiblySent];
          if (all.length !== 1 || !same(all[0], target)) fail('The submissionId does not match the recorded prompt and destination');
          requireUnsent(d, target);
          if (prior.scope === undefined && options.requireIdempotency) fail('This legacy direct submission has no agent hub binding');
          existing = intentFor(d, target);
          if (existing && !('text' in existing.body)) fail('Invalid direct prompt delivery record');
        } else d = { ...fresh(key, [target]), digest: digest ?? fail('Prompt text is required for a new direct submission') };
        if (!existing && body === undefined) fail('Prompt text is required for this direct submission');
        const supported = await idempotent(options.requireIdempotency || !!existing);
        try { return await deliver(d, d.targets[0], { text: backend.clean(body ?? '') }, supported, caller); }
        catch (e) { fail(`${messageOf(e)}${uncertain(d)}`); }
      } finally { sending.delete(key); }
    });
  }

  // Resources never become pasted draft text; named prompts snapshot exact ACP blocks.
  function attach(d: Draft, block: Block) {
    writable(d.key);
    const clean = backend.clean(block), blocks = [...d.blocks, clean];
    persist({ ...d, blocks }); d.blocks = blocks; update(d); return clean;
  }
  command('agent-prompt-attach-file', ([id, file, options], _, caller) => {
    const d = draft(id, caller), name = text(file, 'File'), o = object(options) ? options : {};
    writable(d.key);
    return attach(d, host.attachment(name, { embed: !!o.embed, mimeType: typeof o.mimeType === 'string' ? o.mimeType : 'text/plain' }, backend.requestBodyLimit));
  });
  for (const kind of ['buffer', 'region']) command(`agent-prompt-attach-${kind}`, ([id, resource], _, caller) => {
    if (!object(resource) || typeof resource.text !== 'string') return fail(`Attach ${kind} needs an immutable text snapshot`);
    const uri = text(resource.uri, 'Resource URI'); host.validateUri(uri);
    return attach(draft(id, caller), { type: 'resource', resource: { uri, text: resource.text, mimeType: typeof resource.mimeType === 'string' ? resource.mimeType : 'text/plain' } });
  });
  let named: Record<string, { blocks: Block[] }> = Object.create(null);
  let namedReadable = true;
  if (entries.includes(namedFile)) {
    try {
      const value: unknown = JSON.parse(read(namedFile));
      if (!object(value)) fail('Invalid saved agent prompts');
      for (const [name, v] of Object.entries(value)) {
        if (!object(v)) fail('Invalid saved agent prompt');
        named[backend.cleanDiagnostic(name)] = { blocks: backend.clean(blocksOf(v.blocks)) };
      }
    } catch {
      named = Object.create(null); namedReadable = false;
      host.warn('Skipped unreadable named prompts');
    }
  }
  command('agent-prompt-list', () => Object.keys(named).sort());
  command('agent-prompt-save', async ([id, name], _, caller) => {
    if (!namedReadable) fail('Cannot overwrite unreadable named prompts');
    const d = draft(id, caller), label = backend.cleanDiagnostic(text(name, 'Prompt name')), p = await snapshot(d);
    const next = Object.assign(Object.create(null), named, { [label]: { blocks: backend.clean(p.blocks) } });
    store.write(namedFile, JSON.stringify(next) + '\n'); named = next;
    persist({ ...d, name: label }); d.name = label; update(d); return label;
  });
  command('agent-prompt-load', ([name, targets], _, caller) => {
    const label = backend.cleanDiagnostic(text(name, 'Prompt name')); if (!Object.hasOwn(named, label)) fail('No saved prompt by that name');
    return create({ blocks: named[label].blocks, targets: targets ?? [] }, caller);
  });
  command('agent-session-recall', async ([sid, seq, epoch], _, caller) => {
    backend.own(sid, caller);
    return create({ sid, epoch: epochOf(epoch), blocks: await backend.promptBlocks(sidOf(sid), Number(seq), epochOf(epoch)) }, caller);
  });
  return { stop() {
    return stopping ??= (async () => {
      try {
        await Promise.allSettled(active);
        for (const d of drafts.values()) {
          if (host.hasDraft(idOf(d))) await host.snapshot(idOf(d), s => save(d, s), true);
          persist(d);
        }
      } finally { for (const name of commands) host.remove(name); }
    })();
  } };
}
