// The owner captures source text, runs policy and owns the job; the frame owns point and insertion.
import type { AiBuffer, AiClient, AiModels, AiOwner } from './ai-owner.mts';
import type { Round } from './ai.mts';
import type { SchemeValue } from './main.mts';
import type { InfillBackend } from './ai-models.mts';
import type { Backend, RoundResult } from './models.mts';
import type { SchemeGen } from './threads.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Item = { id: string; text: string; final: boolean };
type Define = (name: string, args: string, doc: string, fn: (argv: SchemeValue[]) => SchemeValue) => { gen?: (argv: SchemeValue[]) => SchemeGen };
interface Source {
  D: Define;
  start(name: string, quiet: boolean, body: () => SchemeGen): EdJob<SchemeValue>;
  read(client: AiClient, backend: Backend, count: { messages: number; tools: number }, round: Round, write: (text: string) => void): Gen<RoundResult>;
  checkFile(backend: Backend, file: string): string;
}
type Point = { client: AiClient; buf: AiBuffer; point: number; ver: number; revision: number; rid: string | null; value: SchemeValue };
type Controller = { backend: InfillBackend; transforms: SchemeValue[]; maxTokens: number | undefined };
type InlineGhost = { anchor: Point; ticket: string; item?: Item; job?: EdJob<SchemeValue> };
const SUPPRESS = 'ai-completion-suppress-hook', ACCEPT = 'ai-completion-accept-hook';
const PREFIX = 4096, SUFFIX = 1024;

export function installAiInline(server: AiOwner, models: AiModels, { D, start, read, checkFile }: Source) {
  const { Ed, L, threads } = server, { S } = L;
  const controllers = new WeakMap<object, Controller>();
  const active = new Map<AiClient, InlineGhost>();
  let sequence = 0;
  const sym = (name: string) => S.intern(name);
  const error = (message: string) => new S.SchemeError('user-error', message, []);
  const alist = (rows: [string, SchemeValue][]) => S.listOf(rows.map(([key, value]) => Object.freeze(S.cons(sym(key), value))));
  L.defvar('ai-inline-controller', false, 'Default inline completion controller, or #f to disable requests.');
  L.defvar(SUPPRESS, S.NIL, 'Suppress an inline request before gathering text. Each hook gets the point snapshot and manual or automatic.');
  L.defvar(ACCEPT, S.NIL, 'Veto an inline insertion with (deny reason). Each hook gets the point snapshot, item, exact slice and all, line or word.');

  function capture(client: AiClient | null | undefined, buf: AiBuffer | null | undefined, point: unknown, rid: string | null): Point {
    if (!client || client.kind !== 'frame' || client.closed || !buf?.file || !client.buffers.has(buf)
      || buf.readOnly || buf.ed.readOnly || buf.ed.fileFormat?.binary || typeof point !== 'number'
      || !Number.isSafeInteger(point) || point < 0 || point > buf.ed.rope.length)
      throw error('Inline completion needs a writable file buffer in the calling frame');
    const value = alist([['buffer', buf.ed], ['point', point + 1], ['revision', buf.ed.ver], ['source', buf.file]]);
    return { client, buf, point, ver: buf.ver, revision: buf.ed.ver, rid, value };
  }
  function check(anchor: Point, ver = anchor.ver, revision = anchor.revision) {
    const { client, buf } = anchor;
    if (client.closed || !client.buffers.has(buf) || server.buffers.live(buf.id) !== buf || buf.ver !== ver
      || buf.ed.ver !== revision || buf.readOnly || buf.ed.readOnly)
      throw error('Inline completion target changed');
  }
  function clear(ghost: InlineGhost, cancel = false) {
    const { client } = ghost.anchor;
    if (active.get(client) !== ghost) return;
    active.delete(client);
    if (cancel) ghost.job?.cancel();
    if (!client.closed) client.send({ t: 'ai.inline', phase: 'clear', ticket: ghost.ticket });
  }
  function open(anchor: Point, ticket?: string) {
    check(anchor);
    const { client, buf, point, ver, rid } = anchor;
    const previous = active.get(client);
    if (previous) clear(previous, true);
    const ghost: InlineGhost = { anchor, ticket: ticket ?? `s${++sequence}` };
    active.set(client, ghost);
    client.send({ t: 'ai.inline', phase: 'open', ticket: ghost.ticket, buf: buf.id, point, ver, rid });
    return ghost;
  }
  function show(ghost: InlineGhost, item: Item) {
    const { client } = ghost.anchor;
    if (active.get(client) !== ghost || client.closed) return;
    if (!item.text && item.final) { clear(ghost); return; }
    ghost.item = item;
    client.send({ t: 'ai.inline', phase: 'item', ticket: ghost.ticket, ...item });
  }
  function* trigger(controller: Controller | undefined, anchor: Point, reason: 'automatic' | 'manual', ghost = open(anchor)): Gen<SchemeValue> {
    try {
      if (active.get(anchor.client) !== ghost) return false;
      if (!controller) {
        if (reason === 'automatic') { clear(ghost); return false; }
        throw error('Inline completion has no model controller. Set `ai-inline-controller` in the editor owner’s init.scm with a registered llama-infill backend (see docs/ai-completion.md).');
      }
      for (const hook of L.hookFns(SUPPRESS)) {
        const answer = yield* S.applyG(L.toFn(hook), [anchor.value, sym(reason)]);
        if (L.truthy(answer)) { clear(ghost); return false; }
      }
      if (active.get(anchor.client) !== ghost) return false;
      check(anchor);
      const { buf, point } = anchor, rope = buf.ed.rope;
      let from = Math.max(0, point - PREFIX), to = Math.min(rope.length, point + SUFFIX);
      // Keep the bounded slices on Unicode scalar boundaries.
      const low = (p: number) => { const c = rope.at(p)?.charCodeAt(0) ?? 0; return c >= 0xdc00 && c <= 0xdfff; };
      if (low(point)) throw error('Inline completion needs point between characters');
      if (low(from)) from++;
      if (low(to)) to--;
      const { backend, transforms, maxTokens } = controller, { model, tier } = models.resolve(backend, undefined, false);
      const file = checkFile(backend, buf.file!), prefix = rope.slice(from, point), suffix = rope.slice(point, to);
      const verify = () => {
        if (active.get(anchor.client) !== ghost || checkFile(backend, buf.file!) !== file) throw error('Inline completion target changed');
        check(anchor);
      };
      const job = ghost.job = start('AI inline', false, function* () {
        let extra: SchemeValue = S.NIL;
        for (const transform of transforms) extra = yield* S.applyG(transform, [extra]);
        const context = S.arr(extra).map((content: SchemeValue) => ({ role: 'user', content: S.str(content, 'ai-inline') }));
        const id = String(++sequence);
        let text = '';
        yield* read(anchor.client, backend, { messages: context.length, tools: 0 },
          beginReceive => models.infillG(backend, { model, tier, prefix, suffix, context, maxTokens }, verify, beginReceive),
          delta => { text += delta; show(ghost, { id, text, final: false }); });
        show(ghost, { id, text, final: true });
        return text;
      });
      // Whatever ends the job before its text is whole withdraws the preview.
      void job.promise.catch(() => clear(ghost));
      return job;
    } catch (e) { clear(ghost); throw e; }
  }

  D('ai-inline', 'backend transforms options', 'Build an inline controller for a llama-infill BACKEND. Each of TRANSFORMS takes the list of excerpts to send along, at first none, and gives a new one. OPTIONS is an alist with max-tokens. No request is sent.', ([backend, transforms, options]) => {
    let maxTokens: number | undefined;
    for (const entry of S.arr(options)) {
      if (!(entry instanceof S.Pair) || entry.car !== sym('max-tokens') || !Number.isSafeInteger(Number(entry.cdr)) || Number(entry.cdr) < 1) throw error('ai-inline: the only option is max-tokens, a number');
      maxTokens = Number(entry.cdr);
    }
    const handle = Object.freeze({ __print: () => '#<ai-inline>' });
    controllers.set(handle, { backend: models.infillBackend(backend), transforms: S.arr(transforms).map((x: SchemeValue) => S.proc(x, 'ai-inline')), maxTokens });
    return handle;
  });
  D('ai-inline-trigger!', 'controller', 'Trigger a manual completion in the calling frame. Return its job or #f when suppressed.',
    () => { throw error('ai-inline-trigger!: cannot wait here'); }).gen = function* ([controller]: SchemeValue[]) {
    const thread = threads.current, b = Ed.E.current;
    return yield* trigger(controllers.get(controller), capture(thread?.client, server.buffers.ofEd(b), b.pt, thread?.rid ?? null), 'manual');
  };

  server.defineCommand('ai-inline-start', async (client, [ticket, ver, point, reason], ctx, id) => {
    let anchor: Point, ghost: InlineGhost;
    try {
      if (typeof ticket !== 'string' || !/^f[0-9]{1,16}$/.test(ticket) || reason !== 'manual' && reason !== 'automatic') throw error('Invalid inline trigger');
      anchor = capture(client, id ? server.buffers.live(id) : null, point, ctx.rid ?? null);
      if (anchor.ver !== ver) throw error('Inline completion target changed before the request');
      ghost = open(anchor, ticket);
    } catch (e) { return { error: server.conditionOf(e) }; }
    const thread = threads.spawn(function* () {
      const job = yield* trigger(controllers.get(L.get('ai-inline-controller')), anchor, reason, ghost);
      return !!job;
    }, { client, buffer: anchor.buf.ed, name: 'Inline completion trigger', debugOnError: false });
    return thread.done.then(value => ({ value }), e => ({ error: server.conditionOf(e) }));
  });
  server.onMessage('ai-inline-cancel', (client, msg) => {
    const ghost = active.get(client);
    if (ghost && ghost.ticket === msg.ticket) clear(ghost, true);
  });
  server.onDisconnect(client => { const ghost = active.get(client); if (ghost) clear(ghost, true); });

  server.defineCommand('ai-inline-accept', async (client, [ticket, itemId, offset, slice, part, ver], _ctx, bufId) => {
    const ghost = active.get(client), item = ghost?.item;
    if (!ghost || !item || ghost.ticket !== ticket || item.id !== itemId || ghost.anchor.buf.id !== bufId
      || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
      || typeof slice !== 'string' || !slice || !item.text.startsWith(slice, offset)
      || part !== 'all' && part !== 'line' && part !== 'word' || typeof ver !== 'number') return { value: false };
    const { anchor } = ghost, { buf, point } = anchor;
    const revision = buf.ed.ver;
    const valid = () => {
      check(anchor, ver, revision);
      return active.get(client) === ghost && ghost.item?.id === itemId && ghost.item.text.startsWith(slice, offset)
        && (offset === 0 ? ver === anchor.ver : buf.ed.rope.slice(point, point + offset) === item.text.slice(0, offset));
    };
    const thread = threads.spawn(function* () {
      if (!valid()) return false;
      const snapshot = alist([['buffer', buf.ed], ['point', point + offset + 1], ['revision', revision], ['source', buf.file]]);
      const candidate = alist([['id', item.id], ['text', item.text.slice(offset)], ['final', item.final]]);
      for (const hook of L.hookFns(ACCEPT)) {
        const answer = yield* S.applyG(L.toFn(hook), [snapshot, candidate, slice, sym(part)]);
        if (answer instanceof S.Pair && answer.car === sym('deny')) {
          const why = answer.cdr instanceof S.Pair && answer.cdr.car;
          return typeof why === 'string' ? why.slice(0, 256) : 'Inline insertion denied';
        }
        if (answer !== false || !valid()) return false;
      }
      return valid();
    }, { client, buffer: buf.ed, name: 'Inline completion acceptance', debugOnError: false });
    return thread.done.then(value => ({ value }), e => ({ error: server.conditionOf(e) }));
  });
}
